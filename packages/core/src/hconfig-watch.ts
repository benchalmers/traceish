import { watch, type FSWatcher } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { resolveHConfigRoots } from "./paths.js";
import {
  InstrumentationConfigSchema,
  type InstrumentationConfig,
} from "./protocol.js";

export interface ResolveHConfigOptions {
  readonly app: string;
  readonly cwd?: string;
  readonly roots?: ReadonlyArray<string>;
}

const readJsonObject = async (filePath: string): Promise<Record<string, unknown>> => {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
};

const readTombstones = async (dirPath: string): Promise<ReadonlyArray<string>> => {
  try {
    return await readdir(path.join(dirPath, "__deleted"));
  } catch {
    return [];
  }
};

export const resolveHConfigInstrumentation = async (
  options: ResolveHConfigOptions,
): Promise<InstrumentationConfig> => {
  const roots = options.roots ?? resolveHConfigRoots(options.cwd);
  let merged: Record<string, unknown> = {};

  for (const root of roots) {
    const baseDir = path.join(root, "traceish");
    const appDir = path.join(baseDir, options.app);

    const baseCfg = await readJsonObject(path.join(baseDir, "config.json"));
    const appCfg = await readJsonObject(path.join(appDir, "config.json"));
    merged = { ...merged, ...baseCfg, ...appCfg };

    const tombstones = [
      ...(await readTombstones(baseDir)),
      ...(await readTombstones(appDir)),
    ];
    for (const key of tombstones) {
      delete merged[key];
    }
  }

  const parsed = InstrumentationConfigSchema.parse(merged);
  if (
    parsed.profile?.enabled &&
    parsed.profile.expiresAt &&
    Date.parse(parsed.profile.expiresAt) <= Date.now()
  ) {
    return {
      ...parsed,
      profile: {
        ...parsed.profile,
        enabled: false,
      },
    };
  }
  return parsed;
};

export interface HConfigWatcherOptions extends ResolveHConfigOptions {
  readonly pollIntervalMs?: number;
  readonly onChange: (config: InstrumentationConfig) => void;
}

export interface HConfigWatcherHandle {
  readonly current: () => InstrumentationConfig;
  readonly close: () => Promise<void>;
}

export const createHConfigWatcher = async (
  options: HConfigWatcherOptions,
): Promise<HConfigWatcherHandle> => {
  let latest = await resolveHConfigInstrumentation(options);
  let lastSnapshot = JSON.stringify(latest);
  const watchers: FSWatcher[] = [];
  let closed = false;

  const check = async (): Promise<void> => {
    if (closed) return;
    const next = await resolveHConfigInstrumentation(options);
    const snap = JSON.stringify(next);
    if (snap !== lastSnapshot) {
      lastSnapshot = snap;
      latest = next;
      options.onChange(next);
    }
  };

  const roots = options.roots ?? resolveHConfigRoots(options.cwd);
  for (const root of roots) {
    const appDir = path.join(root, "traceish", options.app);
    try {
      const w = watch(appDir, { recursive: true }, () => {
        void check();
      });
      w.on("error", () => undefined);
      watchers.push(w);
    } catch {
      // Directory may not exist yet; polling fallback handles creation
    }
  }

  const timer = setInterval(() => {
    void check();
  }, options.pollIntervalMs ?? 1000);
  timer.unref();

  return {
    current: () => latest,
    close: async () => {
      closed = true;
      clearInterval(timer);
      for (const w of watchers) {
        w.close();
      }
    },
  };
};
