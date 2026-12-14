import path from "node:path";
import { pathToFileURL } from "node:url";
import { TRACEISH_COPY } from "./copy.js";
import type { TraceishEvent } from "./protocol.js";

export type LensFormattedValue = string | Readonly<Record<string, unknown>>;

export interface TraceishLens {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly filter: (event: TraceishEvent) => boolean;
  readonly format: (event: TraceishEvent) => LensFormattedValue;
}

const isErrorEvent = (ev: TraceishEvent): boolean => {
  const exitCode = ev.data.exitCode;
  if (typeof exitCode === "number" && exitCode !== 0) return true;
  if (ev.type.endsWith(".error") || ev.type === "proc.stderr") return true;
  if (ev.type === "permission.resolved" && ev.data.approved === false) return true;
  return false;
};

const BUILTIN_LENSES: ReadonlyArray<TraceishLens> = [
  {
    id: "compact",
    title: "Compact Timeline",
    description: "One-line human-readable summary of each event",
    filter: () => true,
    format: (ev) => {
      const time = ev.ts.slice(11, 23);
      const detail =
        typeof ev.data.input === "string"
          ? ev.data.input
          : typeof ev.data.cmd === "string"
            ? ev.data.cmd
            : typeof ev.data.toolName === "string"
              ? ev.data.toolName
              : "";
      const exitSuffix =
        typeof ev.data.exitCode === "number" ? ` (exit=${ev.data.exitCode})` : "";
      return `[${time}] ${ev.host} ${ev.origin}/${ev.app} ${ev.type}${detail ? `: ${detail}` : ""}${exitSuffix}`;
    },
  },
  {
    id: "agent-activity",
    title: "Agent Activity",
    description: "Monitors ishai agent sessions, tool calls, and permission gates",
    filter: (ev) =>
      ev.origin.startsWith("agent:") ||
      ev.type.startsWith("tool.call.") ||
      ev.type.startsWith("agent.") ||
      ev.type.startsWith("permission."),
    format: (ev) => ({
      kind: "stack",
      direction: "horizontal",
      children: [
        {
          kind: "badge",
          label: ev.type,
          tone: isErrorEvent(ev) ? "error" : "info",
        },
        {
          kind: "text",
          value: `${ev.origin} @ ${ev.host} (${ev.app})`,
        },
      ],
    }),
  },
  {
    id: "errors",
    title: "Errors & Denials",
    description: "Shows non-zero exits, stderr spans, and permission denials",
    filter: isErrorEvent,
    format: (ev) => `[ERR] ${ev.ts} ${ev.host}/${ev.app} ${ev.type} ${JSON.stringify(ev.data)}`,
  },
  {
    id: "shell-audit",
    title: "Shell & Process Audit",
    description: "Tracks shell commands, proc.start/exit, and CodeMode evals",
    filter: (ev) =>
      ev.type.startsWith("shell.exec.") ||
      ev.type.startsWith("proc.") ||
      ev.type === "codemode.eval",
    format: (ev) =>
      `${ev.ts} [${ev.origin}] ${ev.type} ${JSON.stringify(ev.data)}`,
  },
  {
    id: "raw",
    title: "Raw JSONL",
    description: "Pass-through JSONL lines for jq or ishai --json",
    filter: () => true,
    format: (ev) => JSON.stringify(ev),
  },
];

export const listBuiltinLenses = (): ReadonlyArray<TraceishLens> => BUILTIN_LENSES;

export const getBuiltinLens = (id: string): TraceishLens | undefined =>
  BUILTIN_LENSES.find((lens) => lens.id === id);

export const loadPlugishLens = async (modulePath: string): Promise<TraceishLens> => {
  const url = `${pathToFileURL(path.resolve(modulePath)).href}?v=${Date.now()}`;
  const mod = (await import(url)) as Record<string, unknown>;
  const candidate =
    typeof mod.createTraceishLens === "function"
      ? (mod.createTraceishLens as () => unknown)()
      : mod.default;

  if (
    !candidate ||
    typeof candidate !== "object" ||
    typeof (candidate as TraceishLens).id !== "string" ||
    typeof (candidate as TraceishLens).filter !== "function" ||
    typeof (candidate as TraceishLens).format !== "function"
  ) {
    throw new Error(TRACEISH_COPY.lensMissingFactory(modulePath));
  }
  return candidate as TraceishLens;
};

export const resolveLens = async (nameOrPath: string): Promise<TraceishLens> => {
  const builtin = getBuiltinLens(nameOrPath);
  if (builtin) return builtin;
  if (nameOrPath.endsWith(".js") || nameOrPath.endsWith(".mjs") || path.isAbsolute(nameOrPath)) {
    return loadPlugishLens(nameOrPath);
  }
  throw new Error(TRACEISH_COPY.lensNotFound(nameOrPath));
};
