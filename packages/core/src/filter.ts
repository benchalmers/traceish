import { TRACEISH_COPY } from "./copy.js";
import type { TraceishEvent, TraceishSensitivity } from "./protocol.js";

export interface TraceishReadPolicy {
  readonly caller: string;
  readonly denySensitivity?: ReadonlyArray<TraceishSensitivity>;
  readonly allowedOrigins?: ReadonlyArray<string>;
  readonly denyApps?: ReadonlyArray<string>;
  readonly redactDataKeys?: ReadonlyArray<RegExp>;
}

const DEFAULT_REDACT_PATTERNS: ReadonlyArray<RegExp> = [
  /SECRET/i,
  /TOKEN/i,
  /PASSWORD/i,
  /API_KEY/i,
];

export const defaultPolicyForCaller = (caller: string): TraceishReadPolicy =>
  caller.startsWith("agent:")
    ? {
        caller,
        denySensitivity: ["restricted"],
        redactDataKeys: DEFAULT_REDACT_PATTERNS,
      }
    : {
        caller,
        redactDataKeys: DEFAULT_REDACT_PATTERNS,
      };

const redactRecord = (
  data: Readonly<Record<string, unknown>>,
  patterns: ReadonlyArray<RegExp>,
): Readonly<Record<string, unknown>> =>
  Object.fromEntries(
    Object.entries(data).map(([key, value]) => [
      key,
      patterns.some((re) => re.test(key)) ? TRACEISH_COPY.redactedValue : value,
    ]),
  );

export const applyReadPolicy = (
  event: TraceishEvent,
  policy: TraceishReadPolicy,
): TraceishEvent | null => {
  if (policy.denySensitivity?.includes(event.sensitivity)) {
    return null;
  }
  if (policy.denyApps?.includes(event.app)) {
    return null;
  }
  if (policy.allowedOrigins && !policy.allowedOrigins.includes(event.origin)) {
    return null;
  }
  const patterns = policy.redactDataKeys ?? DEFAULT_REDACT_PATTERNS;
  return {
    ...event,
    data: redactRecord(event.data, patterns),
  };
};
