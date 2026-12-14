import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { TRACEISH_COPY } from "./copy.js";
import { applyReadPolicy, defaultPolicyForCaller } from "./filter.js";
import { normalizeSocketPath, resolveTraceishPaths } from "./paths.js";
import {
  encodeJsonlFrame,
  IngestFrameSchema,
  QueryRequestSchema,
  type TraceishEvent,
} from "./protocol.js";
import { createJsonlStore, matchesQueryFilter } from "./store.js";

export interface TraceishCollectorOptions {
  readonly logDir?: string;
  readonly ingestSocket?: string;
  readonly querySocket?: string;
  readonly pidFile?: string;
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
  readonly maxAgeHours?: number;
}

export interface RunningTraceishCollector {
  readonly ingestSocket: string;
  readonly querySocket: string;
  readonly close: () => Promise<void>;
}

const prepareUnixSocketPath = (socketPath: string): void => {
  if (process.platform === "win32") return;
  mkdirSync(path.dirname(socketPath), { recursive: true });
  if (existsSync(socketPath)) {
    unlinkSync(socketPath);
  }
};

const listenServer = (
  server: net.Server,
  socketPath: string,
  unixMode?: number,
): Promise<void> =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      if (process.platform !== "win32" && unixMode !== undefined) {
        try {
          chmodSync(socketPath, unixMode);
        } catch {
          // Ignore chmod error on platforms/filesystems that disallow it
        }
      }
      resolve();
    });
  });

export const createTraceishCollector = async (
  options: TraceishCollectorOptions = {},
): Promise<RunningTraceishCollector> => {
  const defaults = resolveTraceishPaths();
  const logDir = options.logDir ?? defaults.logDir;
  const ingestSocket = normalizeSocketPath(options.ingestSocket ?? defaults.ingestSocket);
  const querySocket = normalizeSocketPath(options.querySocket ?? defaults.querySocket);

  const store = createJsonlStore({
    logDir,
    maxFileBytes: options.maxFileBytes,
    maxTotalBytes: options.maxTotalBytes,
    maxAgeHours: options.maxAgeHours,
  });

  const subscribers = new Set<(event: TraceishEvent) => void>();
  const sockets = new Set<net.Socket>();

  const publish = async (events: ReadonlyArray<TraceishEvent>): Promise<void> => {
    for (const ev of events) {
      await store.append(ev);
      for (const sub of subscribers) {
        sub(ev);
      }
    }
  };

  prepareUnixSocketPath(ingestSocket);
  const ingestServer = net.createServer((socket) => {
    sockets.add(socket);
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines.map((l) => l.trim()).filter(Boolean)) {
        void (async () => {
          try {
            const raw = JSON.parse(line) as Record<string, unknown>;
            if (raw.type === "query" || raw.type === "tail") {
              if (!socket.destroyed) {
                socket.write(
                  encodeJsonlFrame({ ok: false, error: TRACEISH_COPY.ingestWriteOnlyError }),
                );
              }
              return;
            }
            const parsed = IngestFrameSchema.parse(raw);
            const events = "events" in parsed ? parsed.events : [parsed];
            await publish(events);
            if ("ack" in parsed && parsed.ack && !socket.destroyed) {
              socket.write(encodeJsonlFrame({ ok: true, accepted: events.length }));
            }
          } catch (err) {
            if (!socket.destroyed) {
              socket.write(
                encodeJsonlFrame({
                  ok: false,
                  error: TRACEISH_COPY.invalidFrame(
                    err instanceof Error ? err.message : String(err),
                  ),
                }),
              );
            }
          }
        })();
      }
    });
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => sockets.delete(socket));
  });

  prepareUnixSocketPath(querySocket);
  const queryServer = net.createServer((socket) => {
    sockets.add(socket);
    let buffer = "";
    const unsubs: Array<() => void> = [];

    const cleanupSubs = (): void => {
      while (unsubs.length > 0) {
        unsubs.pop()?.();
      }
      sockets.delete(socket);
    };

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines.map((l) => l.trim()).filter(Boolean)) {
        void (async () => {
          try {
            const req = QueryRequestSchema.parse(JSON.parse(line));
            const policy = defaultPolicyForCaller(req.caller);
            const historical = await store.query(req);
            for (const ev of historical) {
              const filtered = applyReadPolicy(ev, policy);
              if (filtered && !socket.destroyed) {
                socket.write(encodeJsonlFrame(filtered));
              }
            }
            if (req.type === "query" || !req.follow) {
              if (!socket.destroyed) {
                socket.write(encodeJsonlFrame({ type: "query.end" }));
                socket.end();
              }
              return;
            }
            const listener = (ev: TraceishEvent): void => {
              if (socket.destroyed) return;
              if (!matchesQueryFilter(ev, req)) return;
              const filtered = applyReadPolicy(ev, policy);
              if (filtered) {
                socket.write(encodeJsonlFrame(filtered));
              }
            };
            subscribers.add(listener);
            unsubs.push(() => subscribers.delete(listener));
          } catch (err) {
            if (!socket.destroyed) {
              socket.write(
                encodeJsonlFrame({
                  ok: false,
                  error: TRACEISH_COPY.invalidFrame(
                    err instanceof Error ? err.message : String(err),
                  ),
                }),
              );
              socket.end();
            }
          }
        })();
      }
    });
    socket.on("close", cleanupSubs);
    socket.on("error", cleanupSubs);
  });

  await listenServer(ingestServer, ingestSocket, 0o622);
  await listenServer(queryServer, querySocket, 0o600);

  if (options.pidFile) {
    mkdirSync(path.dirname(options.pidFile), { recursive: true });
    writeFileSync(options.pidFile, String(process.pid), "utf8");
  }

  return {
    ingestSocket,
    querySocket,
    close: async () => {
      subscribers.clear();
      for (const sock of sockets) {
        sock.destroy();
      }
      sockets.clear();
      await Promise.all([
        new Promise<void>((resolve) => ingestServer.close(() => resolve())),
        new Promise<void>((resolve) => queryServer.close(() => resolve())),
      ]);
      if (process.platform !== "win32") {
        if (existsSync(ingestSocket)) unlinkSync(ingestSocket);
        if (existsSync(querySocket)) unlinkSync(querySocket);
      }
      if (options.pidFile && existsSync(options.pidFile)) {
        unlinkSync(options.pidFile);
      }
    },
  };
};
