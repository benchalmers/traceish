import os from "node:os";
import path from "node:path";

export interface TraceishPaths {
  readonly ingestSocket: string;
  readonly querySocket: string;
  readonly logDir: string;
  readonly lockFile: string;
  readonly pidFile: string;
}

export interface ResolvePathsOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homedir?: string;
  readonly uid?: number;
}

export const normalizeSocketPath = (raw: string): string => {
  if (raw.includes("pipe\\") || raw.includes("pipe/")) {
    const collapsed = raw.replace(/\\+/g, "\\");
    return collapsed.startsWith("\\\\.\\pipe\\")
      ? collapsed
      : collapsed.replace(/^\\+\.?\\pipe\\/, "\\\\.\\pipe\\");
  }
  return raw;
};

export const resolveTraceishPaths = (options: ResolvePathsOptions = {}): TraceishPaths => {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.homedir ?? os.homedir();

  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA ?? path.win32.join(home, "AppData", "Local");
    const baseDir = path.win32.join(localAppData, "traceish");
    return {
      ingestSocket: normalizeSocketPath(env.TRACEISH_INGEST_SOCKET ?? "\\\\.\\pipe\\traceish-ingest"),
      querySocket: normalizeSocketPath(env.TRACEISH_QUERY_SOCKET ?? "\\\\.\\pipe\\traceish-query"),
      logDir: env.TRACEISH_LOG_DIR ?? path.win32.join(baseDir, "logs"),
      lockFile: path.win32.join(baseDir, "daemon.lock"),
      pidFile: path.win32.join(baseDir, "daemon.pid"),
    };
  }

  const uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : 1000);
  const runtimeDir = env.XDG_RUNTIME_DIR
    ? path.posix.join(env.XDG_RUNTIME_DIR, "traceish")
    : `/tmp/traceish-${uid}`;
  const stateHome = env.XDG_STATE_HOME ?? path.posix.join(home, ".local", "state");

  return {
    ingestSocket: env.TRACEISH_INGEST_SOCKET ?? path.posix.join(runtimeDir, "ingest.sock"),
    querySocket: env.TRACEISH_QUERY_SOCKET ?? path.posix.join(runtimeDir, "query.sock"),
    logDir: env.TRACEISH_LOG_DIR ?? path.posix.join(stateHome, "traceish", "logs"),
    lockFile: path.posix.join(runtimeDir, "daemon.lock"),
    pidFile: path.posix.join(runtimeDir, "daemon.pid"),
  };
};

export const resolveHConfigRoots = (
  cwd: string = process.cwd(),
  options: ResolvePathsOptions = {},
): ReadonlyArray<string> => {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const roots: string[] = [];

  if (platform === "win32") {
    if (env.ProgramData) roots.push(path.join(env.ProgramData, "hconfig"));
    if (env.APPDATA) roots.push(path.join(env.APPDATA, "hconfig"));
  } else {
    roots.push("/etc/hconfig");
    const cfgHome = env.XDG_CONFIG_HOME ?? path.join(options.homedir ?? os.homedir(), ".config");
    roots.push(path.join(cfgHome, "hconfig"));
  }

  const ancestors: string[] = [];
  let cur = path.resolve(cwd);
  while (true) {
    ancestors.push(path.join(cur, ".hconfig"));
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return [...roots, ...ancestors.reverse()];
};
