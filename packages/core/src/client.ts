import { appendFile, mkdir } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { normalizeSocketPath, resolveTraceishPaths } from "./paths.js";
import {
  encodeJsonlFrame,
  TraceishEventSchema,
  type QueryRequest,
  type TraceishEvent,
} from "./protocol.js";

export interface TraceishClientOptions {
  readonly ingestSocket?: string;
  readonly querySocket?: string;
  readonly fallbackFile?: string;
  readonly connectTimeoutMs?: number;
}

export interface TraceishSubscription {
  readonly close: () => Promise<void>;
}

export interface TraceishClient {
  readonly emit: (event: TraceishEvent) => Promise<void>;
  readonly query: (filter: Partial<QueryRequest>) => Promise<ReadonlyArray<TraceishEvent>>;
  readonly tail: (
    filter: Partial<QueryRequest>,
    onEvent: (event: TraceishEvent) => void,
  ) => Promise<TraceishSubscription>;
}

export const createTraceishClient = (options: TraceishClientOptions = {}): TraceishClient => {
  const defaults = resolveTraceishPaths();
  const ingestSocket = normalizeSocketPath(options.ingestSocket ?? defaults.ingestSocket);
  const querySocket = normalizeSocketPath(options.querySocket ?? defaults.querySocket);
  const timeoutMs = options.connectTimeoutMs ?? 1500;

  const emit = (event: TraceishEvent): Promise<void> =>
    new Promise((resolve) => {
      let settled = false;
      const done = async (writeFallback: boolean): Promise<void> => {
        if (settled) return;
        settled = true;
        if (writeFallback && options.fallbackFile) {
          await mkdir(path.dirname(options.fallbackFile), { recursive: true }).catch(() => undefined);
          await appendFile(options.fallbackFile, encodeJsonlFrame(event), "utf8").catch(
            () => undefined,
          );
        }
        resolve();
      };

      const sock = net.createConnection(ingestSocket, () => {
        sock.write(encodeJsonlFrame({ type: "emit.batch", events: [event], ack: true }));
      });
      sock.unref();

      const timer = setTimeout(() => {
        sock.destroy();
        void done(true);
      }, timeoutMs);
      timer.unref();

      let buf = "";
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (buf.includes("\n")) {
          clearTimeout(timer);
          sock.end();
          void done(false);
        }
      });
      sock.on("error", () => {
        clearTimeout(timer);
        void done(true);
      });
    });

  const query = (filter: Partial<QueryRequest>): Promise<ReadonlyArray<TraceishEvent>> =>
    new Promise((resolve, reject) => {
      const results: TraceishEvent[] = [];
      const sock = net.createConnection(querySocket, () => {
        sock.write(
          encodeJsonlFrame({
            ...filter,
            type: "query",
            caller: filter.caller ?? "human",
            follow: false,
          }),
        );
      });

      let buf = "";
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines.map((l) => l.trim()).filter(Boolean)) {
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            if (parsed.type === "query.end") {
              sock.end();
              resolve(results);
              return;
            }
            if (parsed.ok === false) {
              sock.end();
              reject(new Error(String(parsed.error ?? "Query failed")));
              return;
            }
            results.push(TraceishEventSchema.parse(parsed));
          } catch {
            // Ignore malformed line
          }
        }
      });
      sock.on("end", () => resolve(results));
      sock.on("error", reject);
    });

  const tail = (
    filter: Partial<QueryRequest>,
    onEvent: (event: TraceishEvent) => void,
  ): Promise<TraceishSubscription> =>
    new Promise((resolve, reject) => {
      const sock = net.createConnection(querySocket, () => {
        sock.write(
          encodeJsonlFrame({
            ...filter,
            type: "tail",
            caller: filter.caller ?? "human",
            follow: filter.follow ?? true,
          }),
        );
        resolve({
          close: async () => {
            sock.destroy();
          },
        });
      });

      let buf = "";
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines.map((l) => l.trim()).filter(Boolean)) {
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            if (parsed.type === "query.end") continue;
            onEvent(TraceishEventSchema.parse(parsed));
          } catch {
            // Ignore non-event frame
          }
        }
      });
      sock.on("error", reject);
    });

  return { emit, query, tail };
};
