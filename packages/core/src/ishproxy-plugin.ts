import { randomUUID } from "node:crypto";
import { createTraceishClient, type TraceishSubscription } from "./client.js";
import { QueryRequestSchema, TraceishEventSchema } from "./protocol.js";

export interface TraceishWorkstationPluginOptions {
  readonly ingestSocket?: string;
  readonly querySocket?: string;
  readonly autoStart?: boolean;
}

export interface TraceishWorkstationClientHandle {
  readonly handleMessage: (msg: unknown) => Promise<unknown>;
  readonly close: () => Promise<void>;
}

export interface TraceishWorkstationPlugin {
  readonly id: string;
  readonly version: string;
  readonly isActive: () => boolean;
  readonly activeClients: () => number;
  readonly activate: () => Promise<{ readonly id: string; readonly version: string }>;
  readonly connect: (
    emit: (message: unknown) => void,
  ) => Promise<TraceishWorkstationClientHandle>;
  readonly dispose: () => Promise<void>;
}

export const createTraceishWorkstationPlugin = (
  options: TraceishWorkstationPluginOptions = {},
): TraceishWorkstationPlugin => {
  const id = "traceish-workstation";
  const version = "0.1.0";
  const instanceId = randomUUID();
  const client = createTraceishClient({
    ingestSocket: options.ingestSocket,
    querySocket: options.querySocket,
    autoStart: options.autoStart ?? !process.env.VITEST,
  });

  let active = false;
  const handles = new Set<TraceishWorkstationClientHandle>();

  return {
    id,
    version,
    isActive: () => active,
    activeClients: () => handles.size,
    activate: async () => {
      active = true;
      return { id, version };
    },
    connect: async (emit) => {
      active = true;
      const subscriptions: TraceishSubscription[] = [];

      const handle: TraceishWorkstationClientHandle = {
        handleMessage: async (raw) => {
          const msg = raw as Record<string, unknown>;
          if (msg.type === "proxy.handshake") {
            const ack = {
              type: "proxy.handshake.ack",
              plugin: id,
              negotiatedVersion: version,
              instanceId,
              capabilities: ["trace.tail", "trace.query", "trace.emit"],
            };
            emit(ack);
            return ack;
          }

          if (msg.type === "trace.emit") {
            const ev = TraceishEventSchema.parse(msg.event);
            await client.emit(ev);
            const ack = { type: "trace.emit.ack", ok: true };
            emit(ack);
            return ack;
          }

          if (msg.type === "trace.query") {
            const req = QueryRequestSchema.parse({ ...msg, type: "query", follow: false });
            const events = await client.query(req);
            for (const event of events) {
              emit({ type: "trace.event", event });
            }
            const end = { type: "trace.query.end", count: events.length };
            emit(end);
            return end;
          }

          if (msg.type === "trace.tail") {
            const req = QueryRequestSchema.parse({ ...msg, type: "tail", follow: true });
            const sub = await client.tail(req, (event) => {
              emit({ type: "trace.event", event });
            });
            subscriptions.push(sub);
            return { ok: true };
          }

          return undefined;
        },
        close: async () => {
          handles.delete(handle);
          await Promise.all(subscriptions.map((s) => s.close()));
        },
      };

      handles.add(handle);
      return handle;
    },
    dispose: async () => {
      await Promise.all(Array.from(handles).map((h) => h.close()));
      active = false;
    },
  };
};

export const createIshproxyPlugin = (
  options: TraceishWorkstationPluginOptions = {},
): TraceishWorkstationPlugin => createTraceishWorkstationPlugin(options);
