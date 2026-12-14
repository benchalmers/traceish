import { spawn } from "node:child_process";
import { mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeSocketPath, resolveTraceishPaths } from "./paths.js";

export interface EnsureDaemonOptions {
  readonly ingestSocket?: string;
  readonly querySocket?: string;
  readonly logDir?: string;
  readonly lockFile?: string;
  readonly pidFile?: string;
  readonly cliPath?: string;
  readonly startupTimeoutMs?: number;
  readonly spawnDaemon?: (args: {
    readonly cliPath: string;
    readonly ingestSocket: string;
    readonly querySocket: string;
    readonly logDir: string;
    readonly pidFile: string;
  }) => Promise<number | undefined>;
}

export interface EnsureDaemonResult {
  readonly started: boolean;
  readonly alreadyRunning: boolean;
  readonly pid?: number;
}

export interface TraceishDaemonStatus {
  readonly ingestListening: boolean;
  readonly queryListening: boolean;
  readonly pid?: number;
}

export const isSocketListening = (
  socketPath: string,
  timeoutMs: number = 250,
): Promise<boolean> =>
  new Promise((resolve) => {
    const normalized = normalizeSocketPath(socketPath);
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };

    const sock = net.createConnection(normalized, () => {
      sock.destroy();
      clearTimeout(timer);
      finish(true);
    });
    sock.unref();

    const timer = setTimeout(() => {
      sock.destroy();
      finish(false);
    }, timeoutMs);
    timer.unref();

    sock.on("error", () => {
      clearTimeout(timer);
      finish(false);
    });
  });

const readPid = async (pidFile: string): Promise<number | undefined> => {
  try {
    const raw = await readFile(pidFile, "utf8");
    const pid = Number.parseInt(raw.trim(), 10);
    return Number.isFinite(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
};

const acquireLock = async (lockFile: string): Promise<boolean> => {
  await mkdir(path.dirname(lockFile), { recursive: true });
  try {
    const handle = await open(lockFile, "wx");
    await handle.writeFile(String(process.pid), "utf8");
    await handle.close();
    return true;
  } catch {
    const info = await stat(lockFile).catch(() => null);
    if (info && Date.now() - info.mtimeMs > 10_000) {
      await unlink(lockFile).catch(() => undefined);
      try {
        const handle = await open(lockFile, "wx");
        await handle.writeFile(String(process.pid), "utf8");
        await handle.close();
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
};

const defaultCliPath = (): string => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, "cli.js");
};

const defaultSpawnDaemon: NonNullable<EnsureDaemonOptions["spawnDaemon"]> = async ({
  cliPath,
  ingestSocket,
  querySocket,
  logDir,
  pidFile,
}) => {
  const child = spawn(
    process.execPath,
    [
      cliPath,
      "daemon",
      "--ingest",
      ingestSocket,
      "--query",
      querySocket,
      "--log-dir",
      logDir,
      "--pid-file",
      pidFile,
    ],
    {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    },
  );
  child.unref();
  return child.pid;
};

export const ensureTraceishDaemon = async (
  options: EnsureDaemonOptions = {},
): Promise<EnsureDaemonResult> => {
  if (process.env.TRACEISH_NO_AUTOSTART === "1") {
    return { started: false, alreadyRunning: false };
  }

  const defaults = resolveTraceishPaths();
  const ingestSocket = normalizeSocketPath(options.ingestSocket ?? defaults.ingestSocket);
  const querySocket = normalizeSocketPath(options.querySocket ?? defaults.querySocket);
  const logDir = options.logDir ?? defaults.logDir;
  const lockFile = options.lockFile ?? defaults.lockFile;
  const pidFile = options.pidFile ?? defaults.pidFile;

  if (await isSocketListening(ingestSocket)) {
    return {
      started: false,
      alreadyRunning: true,
      pid: await readPid(pidFile),
    };
  }

  const locked = await acquireLock(lockFile);
  let spawnedPid: number | undefined;
  try {
    if (locked && !(await isSocketListening(ingestSocket))) {
      const spawner = options.spawnDaemon ?? defaultSpawnDaemon;
      spawnedPid = await spawner({
        cliPath: options.cliPath ?? defaultCliPath(),
        ingestSocket,
        querySocket,
        logDir,
        pidFile,
      });
    }

    const deadline = Date.now() + (options.startupTimeoutMs ?? 2000);
    while (Date.now() < deadline) {
      const [inOk, qOk] = await Promise.all([
        isSocketListening(ingestSocket, 150),
        isSocketListening(querySocket, 150),
      ]);
      if (inOk && qOk) {
        return {
          started: locked,
          alreadyRunning: !locked,
          pid: spawnedPid ?? (await readPid(pidFile)),
        };
      }
      await new Promise<void>((r) => {
        const t = setTimeout(r, 40);
        t.unref();
      });
    }

    return {
      started: false,
      alreadyRunning: false,
      pid: spawnedPid,
    };
  } finally {
    if (locked) {
      await unlink(lockFile).catch(() => undefined);
    }
  }
};

export const getTraceishDaemonStatus = async (
  options: Pick<EnsureDaemonOptions, "ingestSocket" | "querySocket" | "pidFile"> = {},
): Promise<TraceishDaemonStatus> => {
  const defaults = resolveTraceishPaths();
  const ingestSocket = normalizeSocketPath(options.ingestSocket ?? defaults.ingestSocket);
  const querySocket = normalizeSocketPath(options.querySocket ?? defaults.querySocket);
  const pidFile = options.pidFile ?? defaults.pidFile;

  const [ingestListening, queryListening, pid] = await Promise.all([
    isSocketListening(ingestSocket),
    isSocketListening(querySocket),
    readPid(pidFile),
  ]);

  return {
    ingestListening,
    queryListening,
    ...(pid !== undefined ? { pid } : {}),
  };
};

export const stopTraceishDaemon = async (
  options: Pick<EnsureDaemonOptions, "pidFile"> = {},
): Promise<{ readonly stopped: boolean; readonly pid?: number }> => {
  const defaults = resolveTraceishPaths();
  const pidFile = options.pidFile ?? defaults.pidFile;
  const pid = await readPid(pidFile);
  if (pid === undefined) {
    return { stopped: false };
  }
  try {
    process.kill(pid);
    await unlink(pidFile).catch(() => undefined);
    return { stopped: true, pid };
  } catch {
    await unlink(pidFile).catch(() => undefined);
    return { stopped: false, pid };
  }
};
