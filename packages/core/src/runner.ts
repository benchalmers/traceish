import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { createTraceishClient } from "./client.js";
import { buildEventFromTraceishInput } from "./protocol.js";

export interface RunWithProvenanceOptions {
  readonly command: string;
  readonly args?: ReadonlyArray<string>;
  readonly app?: string;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly ingestSocket?: string;
  readonly autoStart?: boolean;
  readonly captureStderrBytes?: number;
}

export const runWithProvenance = async (
  options: RunWithProvenanceOptions,
): Promise<number> => {
  const baseEnv = options.env ?? process.env;
  const parentTrace = baseEnv.ISH_TRACE;
  const trace = randomUUID();
  const session = baseEnv.ISH_SESSION ?? randomUUID();
  const origin = baseEnv.ISH_ORIGIN ?? "human";
  const app = options.app ?? path.basename(options.command);
  const maxStderr = options.captureStderrBytes ?? 4096;

  const client = createTraceishClient({
    ingestSocket: options.ingestSocket,
    autoStart: options.autoStart ?? !process.env.VITEST,
  });
  const startedAt = Date.now();

  await client.emit(
    buildEventFromTraceishInput({
      trace,
      parent: parentTrace,
      session,
      origin,
      app,
      type: "proc.start",
      data: { cmd: options.command, args: options.args ?? [] },
    }),
  );

  const childEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    ISH_TRACE: trace,
    ISH_SESSION: session,
    ISH_ORIGIN: origin,
    ...(parentTrace ? { ISH_PARENT: parentTrace } : {}),
  };

  let stderrTail = "";
  const exitCode = await new Promise<number>((resolve, reject) => {
    const child = spawn(options.command, [...(options.args ?? [])], {
      cwd: options.cwd,
      env: childEnv,
      stdio: ["inherit", "inherit", "pipe"],
      windowsHide: false,
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      process.stderr.write(chunk);
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-maxStderr);
    });

    const onSigint = (): void => {
      child.kill("SIGINT");
    };
    const onSigterm = (): void => {
      child.kill("SIGTERM");
    };
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);

    const cleanupSignals = (): void => {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
    };

    child.on("error", (err) => {
      cleanupSignals();
      reject(err);
    });
    child.on("close", (code, signal) => {
      cleanupSignals();
      resolve(code ?? (signal ? 1 : 0));
    });
  });

  await client.emit(
    buildEventFromTraceishInput({
      trace,
      parent: parentTrace,
      session,
      origin,
      app,
      type: "proc.exit",
      data: {
        cmd: options.command,
        exitCode,
        durationMs: Date.now() - startedAt,
        ...(stderrTail ? { stderrTail } : {}),
      },
    }),
  );

  return exitCode;
};
