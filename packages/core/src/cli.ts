#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import path from "node:path";
import { Command } from "commander";
import {
  getAppConfigPaths,
  loadAppConfig,
  setAppConfigKey,
  TraceishCliConfigSchema,
  unsetAppConfigKey,
} from "./app-config.js";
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
    .option("--ingest <path>", "Write-only ingest socket/pipe")
    .option("--query <path>", "Permission-filtered query socket/pipe")
    .option("--log-dir <dir>", "Plain rotating JSONL directory")
    .option("--pid-file <file>", "PID file path")
    .action(async (opts: { ingest?: string; query?: string; logDir?: string; pidFile?: string }) => {
      const cfg = await loadAppConfig("traceish", TraceishCliConfigSchema);
      const collector = await createTraceishCollector({
        ingestSocket: opts.ingest ?? cfg.ingest ?? defaults.ingestSocket,
        querySocket: opts.query ?? cfg.query ?? defaults.querySocket,
        logDir: opts.logDir ?? cfg.logDir ?? defaults.logDir,
        pidFile: opts.pidFile ?? cfg.pidFile ?? defaults.pidFile,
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
    .option("--ingest <path>", "Write-only ingest socket/pipe")
    .option("--query <path>", "Permission-filtered query socket/pipe")
    .option("--pid-file <file>", "PID file path")
    .action(async (opts: { ingest?: string; query?: string; pidFile?: string }) => {
      const cfg = await loadAppConfig("traceish", TraceishCliConfigSchema);
      const status = await getTraceishDaemonStatus({
        ingestSocket: opts.ingest ?? cfg.ingest ?? defaults.ingestSocket,
        querySocket: opts.query ?? cfg.query ?? defaults.querySocket,
        pidFile: opts.pidFile ?? cfg.pidFile ?? defaults.pidFile,
      });
      process.stdout.write(`${JSON.stringify(status)}\n`);
    });

  daemonCmd
    .command("stop")
    .description("Stop a background traceishd process using its PID file")
    .option("--pid-file <file>", "PID file path")
    .action(async (opts: { pidFile?: string }) => {
      const cfg = await loadAppConfig("traceish", TraceishCliConfigSchema);
      const res = await stopTraceishDaemon({
        pidFile: opts.pidFile ?? cfg.pidFile ?? defaults.pidFile,
      });
      process.stdout.write(`${JSON.stringify(res)}\n`);
    });

  program
    .command("emit")
    .description("Write a structured JSONL event to traceishd ingest (write-only)")
    .option("--app <name>", "App name")
    .option("--type <eventType>", "Event type", "log.info")
    .option("--origin <origin>", "Origin tag", process.env.ISH_ORIGIN ?? "human")
    .option("--sensitivity <level>", "normal | sensitive | restricted", "normal")
    .option("--data <json>", "JSON payload", "{}")
    .option("--ingest <path>", "Ingest socket/pipe")
    .action(
      async (opts: {
        app?: string;
        type: string;
        origin: string;
        sensitivity: TraceishSensitivity;
        data: string;
        ingest?: string;
      }) => {
        const cfg = await loadAppConfig("traceish", TraceishCliConfigSchema);
        const client = createTraceishClient({
          ingestSocket: opts.ingest ?? cfg.ingest ?? defaults.ingestSocket,
          autoStart: true,
        });
        await client.emit(
          buildEventFromTraceishInput({
            trace: process.env.ISH_TRACE,
            parent: process.env.ISH_PARENT,
            session: process.env.ISH_SESSION,
            origin: opts.origin,
            app: opts.app ?? cfg.app,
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
    .option("--ingest <path>", "Ingest socket/pipe")
    .action(async (cmdParts: string[], opts: { app?: string; ingest?: string }) => {
      const cfg = await loadAppConfig("traceish", TraceishCliConfigSchema);
      const [command, ...args] = cmdParts;
      if (!command) process.exit(1);
      const code = await runWithProvenance({
        command,
        args,
        app: opts.app,
        ingestSocket: opts.ingest ?? cfg.ingest ?? defaults.ingestSocket,
      });
      process.exit(code);
    });

  program
    .command("query")
    .description("Query permission-filtered historical JSONL logs")
    .option("--caller <id>", "Caller identity")
    .option("--trace <id>", "Filter by trace ID")
    .option("--type <glob>", "Filter by type glob")
    .option("--limit <n>", "Max events")
    .option("--lens <nameOrPath>", "Lens name or plugin file")
    .option("--query <path>", "Query socket/pipe")
    .action(
      async (opts: {
        caller?: string;
        trace?: string;
        type?: string;
        limit?: string;
        lens?: string;
        query?: string;
      }) => {
        const cfg = await loadAppConfig("traceish", TraceishCliConfigSchema);
        const client = createTraceishClient({
          querySocket: opts.query ?? cfg.query ?? defaults.querySocket,
          autoStart: true,
        });
        const lens = await resolveLens(opts.lens ?? cfg.queryLens);
        const events = await client.query({
          caller: opts.caller ?? cfg.caller,
          trace: opts.trace,
          typeGlob: opts.type,
          limit: opts.limit ? Number.parseInt(opts.limit, 10) : cfg.limit,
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
    .option("--caller <id>", "Caller identity")
    .option("--lens <nameOrPath>", "Lens name or plugin file")
    .option("--remote <targets...>", "Stream targets: local or ws://<host>:7474")
    .option("--query <path>", "Local query socket/pipe")
    .action(
      async (opts: {
        caller?: string;
        lens?: string;
        remote?: string[];
        query?: string;
      }) => {
        const cfg = await loadAppConfig("traceish", TraceishCliConfigSchema);
        const lens = await resolveLens(opts.lens ?? cfg.lens);
        const client = createTraceishClient({
          querySocket: opts.query ?? cfg.query ?? defaults.querySocket,
          autoStart: true,
        });
        const sub = await mergeRemoteStreams({
          targets: opts.remote ?? cfg.remotes,
          localClient: client,
          caller: opts.caller ?? cfg.caller,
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

  const cfgCmd = program
    .command("config")
    .description("Inspect and update hconfig-backed settings for traceish");

  cfgCmd
    .command("list")
    .description("Print effective merged configuration")
    .action(async () => {
      const cfg = await loadAppConfig("traceish", TraceishCliConfigSchema);
      process.stdout.write(`${JSON.stringify(cfg, null, 2)}\n`);
    });

  cfgCmd
    .command("get")
    .argument("<key>", "Config key")
    .action(async (key: string) => {
      const cfg = (await loadAppConfig("traceish", TraceishCliConfigSchema)) as Record<string, unknown>;
      process.stdout.write(`${JSON.stringify(cfg[key] ?? null)}\n`);
    });

  cfgCmd
    .command("set")
    .argument("<key>", "Config key")
    .argument("<value>", "Value (JSON or string)")
    .option("--project", "Write to project .hconfig instead of user hconfig")
    .action(async (key: string, value: string, opts: { project?: boolean }) => {
      const res = await setAppConfigKey("traceish", key, value, { project: opts.project });
      process.stdout.write(`${JSON.stringify(res)}\n`);
    });

  cfgCmd
    .command("unset")
    .argument("<key>", "Config key")
    .option("--project", "Write __deleted tombstone in project .hconfig")
    .action(async (key: string, opts: { project?: boolean }) => {
      const res = await unsetAppConfigKey("traceish", key, { project: opts.project });
      process.stdout.write(`${JSON.stringify(res)}\n`);
    });

  cfgCmd
    .command("paths")
    .action(() => {
      process.stdout.write(`${JSON.stringify(getAppConfigPaths("traceish"), null, 2)}\n`);
    });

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
