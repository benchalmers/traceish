import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import {
  applyReadPolicy,
  buildEventFromTraceishInput,
  createHConfigWatcher,
  createIshproxyPlugin,
  createJsonlStore,
  createTraceishClient,
  createTraceishCollector,
  createTraceishWorkstationPlugin,
  decodeJsonlFrame,
  defaultPolicyForCaller,
  encodeJsonlFrame,
  ensureTraceishDaemon,
  generateShellInit,
  getAppConfigPaths,
  getBuiltinLens,
  getTraceishDaemonStatus,
  listBuiltinLenses,
  loadAppConfig,
  loadPlugishLens,
  mergeRemoteStreams,
  normalizeSocketPath,
  resolveHConfigInstrumentation,
  resolveHConfigRoots,
  resolveLens,
  resolveTraceishPaths,
  runWithProvenance,
  setAppConfigKey,
  stopTraceishDaemon,
  TraceishCliConfigSchema,
  TraceishEventSchema,
  unsetAppConfigKey,
  type TraceishEvent,
} from "./index.js";

const makeTestSocket = (label: string): string =>
  process.platform === "win32"
    ? `\\\\.\\pipe\\traceish-test-${label}-${randomUUID()}`
    : path.join(os.tmpdir(), `traceish-test-${label}-${randomUUID()}.sock`);

describe("traceish core (cross-platform Windows & Linux, no fuseish)", () => {
  it("normalizes pnpm double-escaped Windows named pipes, resolves OS paths, and frames JSONL events", () => {
    expect(normalizeSocketPath("\\\\\\\\.\\\\pipe\\\\traceish-ingest")).toBe(
      "\\\\.\\pipe\\traceish-ingest",
    );
    expect(normalizeSocketPath("/tmp/traceish.sock")).toBe("/tmp/traceish.sock");

    const winPaths = resolveTraceishPaths({
      platform: "win32",
      env: { LOCALAPPDATA: "C:\\Users\\ben\\AppData\\Local" },
      homedir: "C:\\Users\\ben",
    });
    expect(winPaths.ingestSocket).toBe("\\\\.\\pipe\\traceish-ingest");
    expect(winPaths.querySocket).toBe("\\\\.\\pipe\\traceish-query");
    expect(winPaths.logDir).toContain("traceish");

    const linuxPaths = resolveTraceishPaths({
      platform: "linux",
      env: {
        XDG_RUNTIME_DIR: "/run/user/1000",
        XDG_STATE_HOME: "/home/ben/.local/state",
      },
      homedir: "/home/ben",
    });
    expect(linuxPaths.ingestSocket).toBe("/run/user/1000/traceish/ingest.sock");
    expect(linuxPaths.querySocket).toBe("/run/user/1000/traceish/query.sock");
    expect(linuxPaths.logDir).toBe("/home/ben/.local/state/traceish/logs");

    const winRoots = resolveHConfigRoots("C:\\Users\\ben\\proj", {
      platform: "win32",
      env: { ProgramData: "C:\\ProgramData", APPDATA: "C:\\Users\\ben\\AppData\\Roaming" },
      homedir: "C:\\Users\\ben",
    });
    expect(winRoots.length).toBeGreaterThanOrEqual(2);
    const linuxRoots = resolveHConfigRoots("/home/ben/proj", {
      platform: "linux",
      env: { XDG_CONFIG_HOME: "/home/ben/.config" },
      homedir: "/home/ben",
    });
    expect(linuxRoots).toContain("/etc/hconfig");

    const ev = TraceishEventSchema.parse({
      ts: new Date().toISOString(),
      trace: "tr-1",
      origin: "human",
      host: "innsmouth",
      app: "ishshell",
      type: "shell.exec.start",
      data: { input: "ls" },
    });
    expect(ev.scope).toBe("user");
    expect(ev.sensitivity).toBe("normal");

    const frame = encodeJsonlFrame(ev);
    expect(decodeJsonlFrame(frame, TraceishEventSchema)).toEqual(ev);
  });

  it("rotates plain .jsonl files, prunes oldest logs, and enforces permission-filtered reads", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "traceish-store-"));
    try {
      const store = createJsonlStore({
        logDir: dir,
        maxFileBytes: 220,
        maxTotalBytes: 1200,
      });

      const base: Omit<TraceishEvent, "ts" | "trace" | "type"> = {
        origin: "human",
        host: "host-a",
        app: "ishshell",
        scope: "user",
        sensitivity: "normal",
        data: {},
      };

      await store.append({
        ...base,
        ts: "2026-12-14T10:00:00.000Z",
        trace: "tr-1",
        type: "shell.exec.start",
        data: { API_KEY: "super-secret-123", cmd: "ls" },
      });
      await store.append({
        ...base,
        ts: "2026-12-14T10:00:01.000Z",
        trace: "tr-2",
        type: "browser.navigate",
        sensitivity: "restricted",
        app: "bank-app",
        data: { url: "https://bank.example" },
      });
      await store.append({
        ...base,
        ts: "2026-12-14T10:00:02.000Z",
        trace: "tr-3",
        origin: "agent:ishai-1",
        type: "tool.call.result",
        data: { ok: true, padding: "x".repeat(120) },
      });

      const files = await store.listFiles();
      expect(files.length).toBeGreaterThanOrEqual(2);

      const allEvents = await store.query({});
      expect(allEvents.length).toBeGreaterThanOrEqual(1);

      const agentPolicy = defaultPolicyForCaller("agent:ishai-1");
      const agentVisible = allEvents
        .map((ev) => applyReadPolicy(ev, agentPolicy))
        .filter((ev): ev is TraceishEvent => ev !== null);

      expect(agentVisible.some((e) => e.sensitivity === "restricted")).toBe(false);
      const firstIfPresent = agentVisible.find((e) => e.trace === "tr-1");
      if (firstIfPresent) {
        expect(firstIfPresent.data.API_KEY).toBe("[REDACTED]");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces write-only ingest isolation, live filtered tailing, and offline fallback", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "traceish-collector-"));
    const fallbackDir = await mkdtemp(path.join(os.tmpdir(), "traceish-fallback-"));
    const ingestSocket = makeTestSocket("ingest");
    const querySocket = makeTestSocket("query");
    const fallbackFile = path.join(fallbackDir, "fallback.jsonl");

    // Offline emit falls back to fallbackFile without throwing
    const offlineClient = createTraceishClient({
      ingestSocket,
      querySocket,
      fallbackFile,
    });
    await offlineClient.emit(
      buildEventFromTraceishInput({
        trace: "tr-offline",
        origin: "human",
        app: "ishshell",
        type: "shell.exec.start",
        data: { cmd: "pwd" },
      }),
    );

    const collector = await createTraceishCollector({
      logDir: dir,
      ingestSocket,
      querySocket,
    });

    try {
      // Write-only ingest must NOT leak stored events when a client sends a query frame on ingestSocket
      const ingestReply = await new Promise<string>((resolve, reject) => {
        const sock = net.createConnection(ingestSocket, () => {
          sock.write(encodeJsonlFrame({ type: "query", caller: "human" }));
        });
        let buf = "";
        const timer = setTimeout(() => {
          sock.end();
          resolve(buf);
        }, 120);
        timer.unref();
        sock.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          if (buf.includes("\n")) {
            clearTimeout(timer);
            sock.end();
            resolve(buf);
          }
        });
        sock.on("error", reject);
      });
      const parsedIngest = JSON.parse(ingestReply.trim()) as { ok: boolean; error?: string };
      expect(parsedIngest.ok).toBe(false);

      const client = createTraceishClient({ ingestSocket, querySocket });
      await client.emit(
        buildEventFromTraceishInput({
          trace: "tr-pub",
          origin: "human",
          app: "ishshell",
          type: "shell.exec.start",
          data: { TOKEN: "secret-tok", cmd: "echo hi" },
        }),
      );
      await client.emit(
        buildEventFromTraceishInput({
          trace: "tr-priv",
          origin: "human",
          app: "bank-app",
          sensitivity: "restricted",
          type: "browser.navigate",
          data: { url: "https://bank.example" },
        }),
      );

      // Query as agent:ishai -> restricted omitted, TOKEN redacted
      const agentResults = await client.query({ caller: "agent:ishai" });
      expect(agentResults.map((e) => e.trace)).toEqual(["tr-pub"]);
      expect(agentResults[0]?.data.TOKEN).toBe("[REDACTED]");

      // Live tail receives new events
      const tailed: TraceishEvent[] = [];
      const sub = await client.tail(
        { caller: "human", follow: true },
        (ev) => tailed.push(ev),
      );
      await client.emit(
        buildEventFromTraceishInput({
          trace: "tr-live",
          origin: "human",
          app: "ishshell",
          type: "shell.exec.exit",
          data: { exitCode: 0 },
        }),
      );
      await new Promise((r) => setTimeout(r, 80));
      await sub.close();
      expect(tailed.some((e) => e.trace === "tr-live")).toBe(true);
    } finally {
      await collector.close();
      await rm(dir, { recursive: true, force: true });
      await rm(fallbackDir, { recursive: true, force: true });
    }
  });

  it("resolves hconfig hierarchy, __deleted/ tombstones, time-boxed profiling, and live reload", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "traceish-hconfig-"));
    const machineDir = path.join(root, "machine");
    const workspaceDir = path.join(root, "workspace");
    const projectDir = path.join(root, "project");
    await mkdir(path.join(machineDir, "traceish", "ishshell"), { recursive: true });
    await mkdir(path.join(workspaceDir, "traceish", "ishshell"), { recursive: true });
    await mkdir(path.join(projectDir, ".hconfig", "traceish", "ishshell"), { recursive: true });

    try {
      await writeFile(
        path.join(machineDir, "traceish", "ishshell", "config.json"),
        JSON.stringify({ level: "warn", sampleRate: 0.5 }),
      );
      await writeFile(
        path.join(workspaceDir, "traceish", "ishshell", "config.json"),
        JSON.stringify({
          level: "debug",
          profile: {
            enabled: true,
            expiresAt: new Date(Date.now() - 10_000).toISOString(), // already expired
            cpu: true,
          },
        }),
      );
      await writeFile(
        path.join(projectDir, ".hconfig", "traceish", "ishshell", "config.json"),
        JSON.stringify({ level: "trace", sampleRate: 1 }),
      );

      const resolved = await resolveHConfigInstrumentation({
        app: "ishshell",
        roots: [
          machineDir,
          workspaceDir,
          path.join(projectDir, ".hconfig"),
        ],
      });
      expect(resolved.level).toBe("trace");
      expect(resolved.sampleRate).toBe(1);
      expect(resolved.profile?.enabled).toBe(false); // expired!

      // Tombstone __deleted/ reverts project override
      await mkdir(
        path.join(projectDir, ".hconfig", "traceish", "ishshell", "__deleted"),
        { recursive: true },
      );
      await writeFile(
        path.join(projectDir, ".hconfig", "traceish", "ishshell", "__deleted", "level"),
        "",
      );
      const afterTombstone = await resolveHConfigInstrumentation({
        app: "ishshell",
        roots: [
          machineDir,
          workspaceDir,
          path.join(projectDir, ".hconfig"),
        ],
      });
      expect(afterTombstone.level).toBe("info");

      // Live watcher picks up config edits without restart
      let updatedLevel = "";
      const watcher = await createHConfigWatcher({
        app: "ishshell",
        roots: [machineDir, workspaceDir],
        pollIntervalMs: 50,
        onChange: (cfg) => {
          updatedLevel = cfg.level;
        },
      });
      try {
        await writeFile(
          path.join(workspaceDir, "traceish", "ishshell", "config.json"),
          JSON.stringify({ level: "error" }),
        );
        await new Promise((r) => setTimeout(r, 150));
        expect(updatedLevel).toBe("error");
      } finally {
        await watcher.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("filters and formats events through built-in and plugish ESM lenses", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "traceish-lens-"));
    try {
      const evAgent = buildEventFromTraceishInput({
        trace: "tr-a1",
        origin: "agent:ishai-1",
        app: "ishai",
        type: "tool.call.start",
        data: { toolName: "fs.read" },
      });
      const evErr = buildEventFromTraceishInput({
        trace: "tr-e1",
        origin: "human",
        app: "ishshell",
        type: "shell.exec.exit",
        data: { exitCode: 2, input: "cat missing" },
      });

      const agentLens = getBuiltinLens("agent-activity");
      expect(agentLens?.filter(evAgent)).toBe(true);
      expect(agentLens?.filter(evErr)).toBe(false);
      expect(typeof agentLens?.format(evAgent)).toBe("object");

      const errorLens = getBuiltinLens("errors");
      expect(errorLens?.filter(evErr)).toBe(true);
      expect(errorLens?.filter(evAgent)).toBe(false);

      const compactLens = getBuiltinLens("compact");
      expect(String(compactLens?.format(evErr))).toContain("shell.exec.exit");

      const rawLens = getBuiltinLens("raw");
      expect(String(rawLens?.format(evErr))).toContain('"trace":"tr-e1"');

      const auditLens = getBuiltinLens("shell-audit");
      expect(auditLens?.filter(evErr)).toBe(true);
      expect(String(auditLens?.format(evErr))).toContain("shell.exec.exit");
      expect(listBuiltinLenses().length).toBe(5);
      expect((await resolveLens("compact")).id).toBe("compact");

      const lensPath = path.join(dir, "custom-lens.mjs");
      await writeFile(
        lensPath,
        [
          "export const createTraceishLens = () => ({",
          '  id: "custom-ok",',
          '  title: "Custom",',
          '  filter: (ev) => ev.app === "ishai",',
          '  format: (ev) => `CUSTOM:${ev.trace}`,',
          "});",
        ].join("\n"),
      );
      const custom = await loadPlugishLens(lensPath);
      expect(custom.id).toBe("custom-ok");
      expect(custom.filter(evAgent)).toBe(true);
      expect(custom.format(evAgent)).toBe("CUSTOM:tr-a1");
      expect((await resolveLens(lensPath)).id).toBe("custom-ok");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("propagates provenance in traceish run and generates bash/powershell init hooks", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "traceish-run-"));
    const ingestSocket = makeTestSocket("run-ingest");
    const querySocket = makeTestSocket("run-query");
    const collector = await createTraceishCollector({
      logDir: dir,
      ingestSocket,
      querySocket,
    });

    try {
      const parentTrace = "parent-trace-xyz";
      const code = await runWithProvenance({
        command: process.execPath,
        args: [
          "-e",
          "if (process.env.ISH_PARENT !== 'parent-trace-xyz' || !process.env.ISH_TRACE || process.env.ISH_TRACE === 'parent-trace-xyz') process.exit(42); console.error('err-sample');",
        ],
        ingestSocket,
        env: {
          ...process.env,
          ISH_TRACE: parentTrace,
          ISH_SESSION: "sess-run-1",
          ISH_ORIGIN: "human",
        },
      });
      expect(code).toBe(0);

      await new Promise((r) => setTimeout(r, 60));
      const client = createTraceishClient({ ingestSocket, querySocket });
      const events = await client.query({ caller: "human", session: "sess-run-1" });
      expect(events.some((e) => e.type === "proc.start" && e.parent === parentTrace)).toBe(true);
      const exitEv = events.find((e) => e.type === "proc.exit");
      expect(exitEv?.data.exitCode).toBe(0);
      expect(String(exitEv?.data.stderrTail ?? "")).toContain("err-sample");

      const bashHook = generateShellInit("bash");
      expect(bashHook).toContain("ISH_TRACE");
      expect(bashHook).toContain("traceish emit");

      const psHook = generateShellInit("powershell");
      expect(psHook).toContain("ISH_TRACE");
      expect(psHook).toContain("traceish emit");
    } finally {
      await collector.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("streams permission-filtered remote logs and accepts outbound emit via ishproxy traceish-workstation plugin", async () => {
    const localDir = await mkdtemp(path.join(os.tmpdir(), "traceish-local-"));
    const remoteDir = await mkdtemp(path.join(os.tmpdir(), "traceish-remote-"));
    const localIngest = makeTestSocket("l-in");
    const localQuery = makeTestSocket("l-q");
    const remoteIngest = makeTestSocket("r-in");
    const remoteQuery = makeTestSocket("r-q");

    const localCollector = await createTraceishCollector({
      logDir: localDir,
      ingestSocket: localIngest,
      querySocket: localQuery,
    });
    const remoteCollector = await createTraceishCollector({
      logDir: remoteDir,
      ingestSocket: remoteIngest,
      querySocket: remoteQuery,
    });

    const plugin = createIshproxyPlugin({
      ingestSocket: remoteIngest,
      querySocket: remoteQuery,
    });
    expect(plugin.isActive()).toBe(false);
    expect(plugin.activeClients()).toBe(0);
    await plugin.activate();
    expect(plugin.isActive()).toBe(true);

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.on("listening", () => resolve()));
    const addr = wss.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    wss.on("connection", (ws) => {
      let handle: Awaited<ReturnType<typeof plugin.connect>> | undefined;
      ws.on("message", (raw) => {
        void (async () => {
          const msg = JSON.parse(raw.toString()) as { type?: string };
          if (msg.type === "proxy.handshake") {
            handle = await plugin.connect((out) => {
              if (ws.readyState === ws.OPEN) {
                ws.send(encodeJsonlFrame(out));
              }
            });
          }
          if (handle) {
            await handle.handleMessage(msg);
          }
        })();
      });
      ws.on("close", () => {
        if (handle) void handle.close();
      });
    });

    try {
      const merged: TraceishEvent[] = [];
      const mergeSub = await mergeRemoteStreams({
        targets: ["local", `ws://127.0.0.1:${port}`],
        localClient: createTraceishClient({ ingestSocket: localIngest, querySocket: localQuery }),
        caller: "agent:ishai-1",
        reconnectDelayMs: 50,
        onEvent: (ev) => merged.push(ev),
      });

      // Emit locally and outbound to remote via client
      const localClient = createTraceishClient({ ingestSocket: localIngest, querySocket: localQuery });
      await localClient.emit(
        buildEventFromTraceishInput({
          trace: "tr-loc-1",
          origin: "human",
          host: "laptop",
          app: "ishshell",
          type: "shell.exec.start",
        }),
      );

      const remoteClient = createTraceishClient({
        ingestSocket: remoteIngest,
        querySocket: remoteQuery,
      });
      await remoteClient.emit(
        buildEventFromTraceishInput({
          trace: "tr-rem-1",
          origin: "human",
          host: "innsmouth",
          app: "portish",
          type: "service.start",
        }),
      );
      await remoteClient.emit(
        buildEventFromTraceishInput({
          trace: "tr-rem-secret",
          origin: "human",
          host: "innsmouth",
          app: "bank-app",
          sensitivity: "restricted",
          type: "browser.navigate",
        }),
      );

      await new Promise((r) => setTimeout(r, 150));
      expect(merged.some((e) => e.trace === "tr-loc-1" && e.host === "laptop")).toBe(true);
      expect(merged.some((e) => e.trace === "tr-rem-1" && e.host === "innsmouth")).toBe(true);
      expect(merged.some((e) => e.trace === "tr-rem-secret")).toBe(false);

      // Direct plugin handle trace.emit + trace.query
      const directEmitted: unknown[] = [];
      const directHandle = await plugin.connect((m) => directEmitted.push(m));
      expect(plugin.activeClients()).toBeGreaterThanOrEqual(1);
      await directHandle.handleMessage({
        type: "trace.emit",
        event: buildEventFromTraceishInput({
          trace: "tr-via-plugin",
          origin: "human",
          host: "mobile",
          app: "client",
          type: "client.open_url",
        }),
      });
      await directHandle.handleMessage({ type: "trace.query", caller: "human" });
      expect(directEmitted.some((m) => (m as { type?: string }).type === "trace.emit.ack")).toBe(true);
      expect(directEmitted.some((m) => (m as { type?: string }).type === "trace.query.end")).toBe(true);
      await directHandle.close();

      // Closing remote WS emits traceish.remote.disconnected without crashing
      wss.clients.forEach((c) => c.close());
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise((r) => setTimeout(r, 100));
      expect(merged.some((e) => e.type === "traceish.remote.disconnected")).toBe(true);

      await mergeSub.close();
    } finally {
      await plugin.dispose();
      await localCollector.close();
      await remoteCollector.close();
      await rm(localDir, { recursive: true, force: true });
      await rm(remoteDir, { recursive: true, force: true });
    }
  });

  it("auto-starts traceishd on demand when not running, reports status, and respects TRACEISH_NO_AUTOSTART", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "traceish-autostart-"));
    const ingestSocket = makeTestSocket("auto-in");
    const querySocket = makeTestSocket("auto-q");
    const lockFile = path.join(dir, "daemon.lock");
    const pidFile = path.join(dir, "daemon.pid");
    let spawnedCollector: Awaited<ReturnType<typeof createTraceishCollector>> | undefined;

    try {
      // Respects TRACEISH_NO_AUTOSTART=1
      process.env.TRACEISH_NO_AUTOSTART = "1";
      const skipped = await ensureTraceishDaemon({
        ingestSocket,
        querySocket,
        lockFile,
        pidFile,
      });
      expect(skipped.started).toBe(false);
      expect(skipped.alreadyRunning).toBe(false);
      delete process.env.TRACEISH_NO_AUTOSTART;

      const offlineStatus = await getTraceishDaemonStatus({ ingestSocket, querySocket, pidFile });
      expect(offlineStatus.ingestListening).toBe(false);
      expect(offlineStatus.queryListening).toBe(false);
      expect(await stopTraceishDaemon({ pidFile })).toEqual({ stopped: false });

      // Auto-start via client emit + query
      let spawnCount = 0;
      const client = createTraceishClient({
        ingestSocket,
        querySocket,
        logDir: dir,
        lockFile,
        pidFile,
        autoStart: true,
        spawnDaemon: async (args) => {
          spawnCount += 1;
          spawnedCollector = await createTraceishCollector({
            ingestSocket: args.ingestSocket,
            querySocket: args.querySocket,
            logDir: args.logDir,
            pidFile: args.pidFile,
          });
          return process.pid;
        },
      });

      await client.emit(
        buildEventFromTraceishInput({
          trace: "tr-auto-1",
          origin: "human",
          app: "ishshell",
          type: "shell.exec.start",
        }),
      );
      expect(spawnCount).toBe(1);

      const events = await client.query({ caller: "human" });
      expect(events.map((e) => e.trace)).toEqual(["tr-auto-1"]);

      // Second ensureTraceishDaemon sees it already running
      const second = await ensureTraceishDaemon({
        ingestSocket,
        querySocket,
        lockFile,
        pidFile,
      });
      expect(second.alreadyRunning).toBe(true);
      expect(second.started).toBe(false);

      const onlineStatus = await getTraceishDaemonStatus({ ingestSocket, querySocket, pidFile });
      expect(onlineStatus.ingestListening).toBe(true);
      expect(onlineStatus.queryListening).toBe(true);
      expect(onlineStatus.pid).toBe(process.pid);
    } finally {
      delete process.env.TRACEISH_NO_AUTOSTART;
      await spawnedCollector?.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("backs CLI defaults with hconfig and supports set/unset with __deleted tombstones", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "traceish-appcfg-"));
    const appData = path.join(dir, "user-appdata");
    const projectDir = path.join(dir, "proj");
    await mkdir(projectDir, { recursive: true });

    try {
      const paths = getAppConfigPaths("traceish", {
        cwd: projectDir,
        platform: "win32",
        env: { APPDATA: appData },
        homedir: dir,
      });
      expect(paths.userConfigFile).toContain("traceish");

      await setAppConfigKey("traceish", "lens", "errors", {
        cwd: projectDir,
        platform: "win32",
        env: { APPDATA: appData },
        homedir: dir,
      });
      await setAppConfigKey("traceish", "limit", "25", {
        cwd: projectDir,
        platform: "win32",
        env: { APPDATA: appData },
        homedir: dir,
      });
      await setAppConfigKey("traceish", "remotes", '["local","ws://innsmouth:7474"]', {
        cwd: projectDir,
        project: true,
        platform: "win32",
        env: { APPDATA: appData },
        homedir: dir,
      });

      const cfg = await loadAppConfig("traceish", TraceishCliConfigSchema, {
        cwd: projectDir,
        platform: "win32",
        env: { APPDATA: appData },
        homedir: dir,
        roots: [path.join(appData, "hconfig"), path.join(projectDir, ".hconfig")],
      });
      expect(cfg.lens).toBe("errors");
      expect(cfg.limit).toBe(25);
      expect(cfg.remotes).toEqual(["local", "ws://innsmouth:7474"]);

      // Unsetting in project creates __deleted tombstone so schema default applies
      await unsetAppConfigKey("traceish", "remotes", {
        cwd: projectDir,
        project: true,
        platform: "win32",
        env: { APPDATA: appData },
        homedir: dir,
      });
      const afterUnset = await loadAppConfig("traceish", TraceishCliConfigSchema, {
        cwd: projectDir,
        platform: "win32",
        env: { APPDATA: appData },
        homedir: dir,
        roots: [path.join(appData, "hconfig"), path.join(projectDir, ".hconfig")],
      });
      expect(afterUnset.remotes).toEqual(["local"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
