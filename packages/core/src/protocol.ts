import { randomUUID } from "node:crypto";
import os from "node:os";
import { z } from "zod";

export const TraceishScopeSchema = z.enum(["user", "app", "computer"]);
export type TraceishScope = z.infer<typeof TraceishScopeSchema>;

export const TraceishSensitivitySchema = z.enum(["normal", "sensitive", "restricted"]);
export type TraceishSensitivity = z.infer<typeof TraceishSensitivitySchema>;

export const TraceishEventSchema = z.object({
  ts: z.string().min(1),
  trace: z.string().min(1),
  parent: z.string().min(1).optional(),
  session: z.string().min(1).optional(),
  origin: z.string().min(1),
  host: z.string().min(1),
  app: z.string().min(1),
  scope: TraceishScopeSchema.default("user"),
  type: z.string().min(1),
  sensitivity: TraceishSensitivitySchema.default("normal"),
  data: z.record(z.unknown()).default({}),
});
export type TraceishEvent = z.infer<typeof TraceishEventSchema>;

export const IngestFrameSchema = z.union([
  z.object({
    type: z.literal("emit.batch"),
    events: z.array(TraceishEventSchema),
    ack: z.boolean().optional(),
  }),
  TraceishEventSchema,
]);
export type IngestFrame = z.infer<typeof IngestFrameSchema>;

export const QueryRequestSchema = z.object({
  type: z.enum(["query", "tail"]),
  caller: z.string().min(1).default("human"),
  since: z.string().optional(),
  until: z.string().optional(),
  trace: z.string().optional(),
  session: z.string().optional(),
  origin: z.string().optional(),
  host: z.string().optional(),
  app: z.string().optional(),
  typeGlob: z.string().optional(),
  limit: z.number().int().positive().optional(),
  follow: z.boolean().optional(),
});
export type QueryRequest = z.infer<typeof QueryRequestSchema>;

export const InstrumentationConfigSchema = z.object({
  level: z.enum(["off", "error", "warn", "info", "debug", "trace"]).default("info"),
  sampleRate: z.number().min(0).max(1).default(1),
  includeTypes: z.array(z.string()).optional(),
  excludeTypes: z.array(z.string()).optional(),
  captureStderrBytes: z.number().int().nonnegative().default(4096),
  profile: z
    .object({
      enabled: z.boolean().default(false),
      expiresAt: z.string().optional(),
      attachTraceId: z.string().optional(),
      cpu: z.boolean().default(false),
      heap: z.boolean().default(false),
    })
    .optional(),
});
export type InstrumentationConfig = z.infer<typeof InstrumentationConfigSchema>;

export const encodeJsonlFrame = (payload: unknown): string => `${JSON.stringify(payload)}\n`;

export const decodeJsonlFrame = <T>(line: string, schema: z.ZodType<T>): T =>
  schema.parse(JSON.parse(line.trim()));

export interface BuildEventInput {
  readonly ts?: string;
  readonly trace?: string;
  readonly parent?: string;
  readonly session?: string;
  readonly origin?: string;
  readonly host?: string;
  readonly app: string;
  readonly scope?: TraceishScope;
  readonly type: string;
  readonly sensitivity?: TraceishSensitivity;
  readonly data?: Readonly<Record<string, unknown>>;
}

export const buildEventFromTraceishInput = (input: BuildEventInput): TraceishEvent =>
  TraceishEventSchema.parse({
    ts: input.ts ?? new Date().toISOString(),
    trace: input.trace ?? randomUUID(),
    ...(input.parent ? { parent: input.parent } : {}),
    ...(input.session ? { session: input.session } : {}),
    origin: input.origin ?? "human",
    host: input.host ?? os.hostname(),
    app: input.app,
    scope: input.scope ?? "user",
    type: input.type,
    sensitivity: input.sensitivity ?? "normal",
    data: input.data ?? {},
  });
