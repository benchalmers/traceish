#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import path from "node:path";
import { Command } from "commander";
import { getTraceishDaemonStatus, stopTraceishDaemon } from "./autostart.js";
import { createTraceishClient } from "./client.js";
import { createTraceishCollector } from "./collector.js";
import { TRACEISH_COPY } from "./copy.js";
import { resolveLens } from "./lenses.js";
import { resolveTraceishPaths } from "./paths.js";
import { buildEventFromTraceishInput, encodeJsonlFrame, type TraceishSensitivity } from "./protocol.js";
import { mergeRemoteStreams } from "./remote-merge.js";
import { runWithProvenance } from "./runner.js";
import { generateShellInit, type SupportedShell } from "./shell-init.js";

export const buildCli = (): Command => {
  const defaults = resolveTraceishPaths();
  const program = new Command().name("traceish").description(TRACEISH_COPY.cliDescription);

  const daemonCmd = program
    .command("daemon")
    .description("Run or manage the traceishd collector (write-only ingest + filtered query/tail)")
    .option("--ingest <path>", "Write-only ingest socket/pipe", defaults.ingestSocket)
    .option("--query <path>", "Permission-filtered query socket/pipe", defaults.querySocket)
    .option("--log-dir <dir>", "Plain rotating JSONL directory", defaults.logDir)
    .option("--pid-file <file>", "PID file path", defaults.pidFile)
    .action(async (opts: { ingest: string; query: string; logDir: string; pidFile: string }) => {
      const collector = await createTraceishCollector({
        ingestSocket: opts.ingest,
        querySocket: opts.query,
        logDir: opts.logDir,
        pidFile: opts.pidFile,
      });
      process.stdout.write(`traceishd ingest: ${collector.ingestSocket}\n`);
      process.stdout.write(`traceishd query:  ${collector.querySocket}\n`);
      const shutdown = async (): Promise<void> => {
        await collector.close();
        process.exit(0);
      };
      process.on("SIGINT", () => void shutdown());
      process.on("SIGTERM", () => void shutdown());
    });

  daemonCmd
    .command("status")
    .description("Check whether traceishd ingest and query endpoints are listening")
    .option("--ingest <path>", "Write-only ingest socket/pipe", defaults.ingestSocket)
    .option("--query <path>", "Permission-filtered query socket/pipe", defaults.querySocket)
    .option("--pid-file <file>", "PID file path", defaults.pidFile)
    .action(async (opts: { ingest: string; query: string; pidFile: string }) => {
      const status = await getTraceishDaemonStatus(opts);
      process.stdout.write(`${JSON.stringify(status)}\n`);
    });

  daemonCmd
    .command("stop")
    .description("Stop a background traceishd process using its PID file")
    .option("--pid-file <file>", "PID file path", defaults.pidFile)
    .action(async (opts: { pidFile: string }) => {
      const res = await stopTraceishDaemon(opts);
      process.stdout.write(`${JSON.stringify(res)}\n`);
    });

  program
    .command("emit")
    .description("Write a structured JSONL event to traceishd ingest (write-only)")
    .option("--app <name>", "App name", "cli")
    .option("--type <eventType>", "Event type", "log.info")
    .option("--origin <origin>", "Origin tag", process.env.ISH_ORIGIN ?? "human")
    .option("--sensitivity <level>", "normal | sensitive | restricted", "normal")
    .option("--data <json>", "JSON payload", "{}")
    .option("--ingest <path>", "Ingest socket/pipe", defaults.ingestSocket)
    .action(
      async (opts: {
        app: string;
        type: string;
        origin: string;
        sensitivity: TraceishSensitivity;
        data: string;
        ingest: string;
      }) => {
        const client = createTraceishClient({ ingestSocket: opts.ingest, autoStart: true });
        await client.emit(
          buildEventFromTraceishInput({
            trace: process.env.ISH_TRACE,
            parent: process.env.ISH_PARENT,
            session: process.env.ISH_SESSION,
            origin: opts.origin,
            app: opts.app,
            type: opts.type,
            sensitivity: opts.sensitivity,
            data: JSON.parse(opts.data) as Record<string, unknown>,
          }),
        );
      },
    );

  program
    .command("run")
    .description("Run a command with provenance env vars and proc.start/proc.exit spans")
    .argument("<cmd...>", "Command and arguments")
    .option("--app <name>", "Override app tag")
    .option("--ingest <path>", "Ingest socket/pipe", defaults.ingestSocket)
    .action(async (cmdParts: string[], opts: { app?: string; ingest: string }) => {
      const [command, ...args] = cmdParts;
      if (!command) process.exit(1);
      const code = await runWithProvenance({
        command,
        args,
        app: opts.app,
        ingestSocket: opts.ingest,
      });
      process.exit(code);
    });

  program
    .command("query")
    .description("Query permission-filtered historical JSONL logs")
    .option("--caller <id>", "Caller identity", "human")
    .option("--trace <id>", "Filter by trace ID")
    .option("--type <glob>", "Filter by type glob")
    .option("--limit <n>", "Max events", "100")
    .option("--lens <nameOrPath>", "Lens name or plugin file", "raw")
    .option("--query <path>", "Query socket/pipe", defaults.querySocket)
    .action(
      async (opts: {
        caller: string;
        trace?: string;
        type?: string;
        limit: string;
        lens: string;
        query: string;
      }) => {
        const client = createTraceishClient({ querySocket: opts.query });
        const lens = await resolveLens(opts.lens);
        const events = await client.query({
          caller: opts.caller,
          trace: opts.trace,
          typeGlob: opts.type,
          limit: Number.parseInt(opts.limit, 10),
        });
        for (const ev of events) {
          if (!lens.filter(ev)) continue;
          const out = lens.format(ev);
          process.stdout.write(typeof out === "string" ? `${out}\n` : encodeJsonlFrame(out));
        }
      },
    );

  program
    .command("tail")
    .description("Stream permission-filtered events through a plugish lens")
    .option("--caller <id>", "Caller identity", "human")
    .option("--lens <nameOrPath>", "Lens name or plugin file", "compact")
    .option("--remote <targets...>", "Stream targets: local or ws://<host>:7474", ["local"])
    .option("--query <path>", "Local query socket/pipe", defaults.querySocket)
    .action(
      async (opts: {
        caller: string;
        lens: string;
        remote: string[];
        query: string;
      }) => {
        const lens = await resolveLens(opts.lens);
        const client = createTraceishClient({ querySocket: opts.query, autoStart: true });
        const sub = await mergeRemoteStreams({
          targets: opts.remote,
          localClient: client,
          caller: opts.caller,
          onEvent: (ev) => {
            if (!lens.filter(ev)) return;
            const out = lens.format(ev);
            process.stdout.write(typeof out === "string" ? `${out}\n` : encodeJsonlFrame(out));
          },
        });
        const shutdown = async (): Promise<void> => {
          await sub.close();
          process.exit(0);
        };
        process.on("SIGINT", () => void shutdown());
        process.on("SIGTERM", () => void shutdown());
      },
    );

  program
    .command("init")
    .description("Print shell hook script for bash or powershell")
    .argument("<shell>", "bash | powershell")
    .action((shell: SupportedShell) => {
      process.stdout.write(`${generateShellInit(shell)}\n`);
    });

  return program;
};

const entryUrl = process.argv[1]
  ? pathToFileURL(path.resolve(process.argv[1])).href
  : "";

if (import.meta.url === entryUrl) {
  void buildCli().parseAsync(process.argv);
}
