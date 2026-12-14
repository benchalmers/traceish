import { randomUUID } from "node:crypto";
import os from "node:os";
import WebSocket from "ws";
import type { TraceishClient, TraceishSubscription } from "./client.js";
import {
  buildEventFromTraceishInput,
  encodeJsonlFrame,
  TraceishEventSchema,
  type QueryRequest,
  type TraceishEvent,
} from "./protocol.js";

export interface MergeRemoteStreamsOptions {
  readonly targets: ReadonlyArray<string>;
  readonly localClient: TraceishClient;
  readonly caller: string;
  readonly filter?: Partial<QueryRequest>;
  readonly reconnectDelayMs?: number;
  readonly onEvent: (event: TraceishEvent) => void;
}

export const mergeRemoteStreams = async (
  options: MergeRemoteStreamsOptions,
): Promise<TraceishSubscription> => {
  let closed = false;
  const closers: Array<() => Promise<void>> = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();

  for (const target of options.targets) {
    if (target === "local") {
      const sub = await options.localClient.tail(
        {
          ...(options.filter ?? {}),
          caller: options.caller,
          follow: true,
        },
        options.onEvent,
      );
      closers.push(() => sub.close());
      continue;
    }

    let currentWs: WebSocket | undefined;

    const connectRemote = (): void => {
      if (closed) return;
      const ws = new WebSocket(target);
      currentWs = ws;

      ws.on("open", () => {
        ws.send(
          encodeJsonlFrame({
            type: "proxy.handshake",
            user: options.caller,
            plugin: "traceish-workstation",
            version: "0.1.0",
            sessionId: randomUUID(),
          }),
        );
      });

      ws.on("message", (raw) => {
        for (const line of raw.toString("utf8").split("\n")) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const msg = JSON.parse(trimmed) as { type?: string; event?: unknown };
            if (msg.type === "proxy.handshake.ack") {
              ws.send(
                encodeJsonlFrame({
                  ...(options.filter ?? {}),
                  type: "trace.tail",
                  caller: options.caller,
                  follow: true,
                }),
              );
            } else if (msg.type === "trace.event") {
              options.onEvent(TraceishEventSchema.parse(msg.event));
            }
          } catch {
            // Ignore malformed remote frame
          }
        }
      });

      const handleDisconnect = (): void => {
        if (closed) return;
        options.onEvent(
          buildEventFromTraceishInput({
            origin: "service:traceish",
            host: os.hostname(),
            app: "traceish",
            type: "traceish.remote.disconnected",
            data: { target },
          }),
        );
        const timer = setTimeout(() => {
          timers.delete(timer);
          connectRemote();
        }, options.reconnectDelayMs ?? 1500);
        timer.unref();
        timers.add(timer);
      };

      ws.on("close", handleDisconnect);
      ws.on("error", () => {
        if (!closed) {
          ws.close();
        }
      });
    };

    connectRemote();
    closers.push(async () => {
      currentWs?.close();
    });
  }

  return {
    close: async () => {
      closed = true;
      for (const timer of timers) {
        clearTimeout(timer);
      }
      timers.clear();
      await Promise.all(closers.map((c) => c()));
    },
  };
};
