import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { resolveHConfigRoots, type ResolvePathsOptions } from "./paths.js";

export const TraceishCliConfigSchema = z.object({
  ingest: z.string().optional(),
  query: z.string().optional(),
  logDir: z.string().optional(),
  pidFile: z.string().optional(),
  lens: z.string().default("compact"),
  queryLens: z.string().default("raw"),
  remotes: z.array(z.string()).default(["local"]),
  caller: z.string().default("human"),
  limit: z.number().int().positive().default(100),
  app: z.string().default("cli"),
});
export type TraceishCliConfig = z.infer<typeof TraceishCliConfigSchema>;

export interface AppConfigOptions extends ResolvePathsOptions {
  readonly cwd?: string;
  readonly roots?: ReadonlyArray<string>;
}

const readJsonObj = async (filePath: string): Promise<Record<string, unknown>> => {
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

export const getAppConfigPaths = (
  app: string,
  options: AppConfigOptions = {},
): {
  readonly roots: ReadonlyArray<string>;
  readonly userConfigFile: string;
  readonly projectConfigFile: string;
} => {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.homedir ?? os.homedir();
  const cwd = options.cwd ?? process.cwd();
  const roots = options.roots ?? resolveHConfigRoots(cwd, options);

  const userRoot =
    platform === "win32"
      ? path.join(env.APPDATA ?? path.join(home, "AppData", "Roaming"), "hconfig")
      : path.join(env.XDG_CONFIG_HOME ?? path.join(home, ".config"), "hconfig");

  return {
    roots,
    userConfigFile: path.join(userRoot, app, "config.json"),
    projectConfigFile: path.join(path.resolve(cwd), ".hconfig", app, "config.json"),
  };
};

export const loadAppConfig = async <T extends z.ZodTypeAny>(
  app: string,
  schema: T,
  options: AppConfigOptions = {},
): Promise<z.infer<T>> => {
  const { roots } = getAppConfigPaths(app, options);
  let merged: Record<string, unknown> = {};

  for (const root of roots) {
    const appDir = path.join(root, app);
    const layer = await readJsonObj(path.join(appDir, "config.json"));
    merged = { ...merged, ...layer };

    const tombstones = await readTombstones(appDir);
    for (const key of tombstones) {
      delete merged[key];
    }
  }

  return schema.parse(merged);
};

export const parseConfigInputValue = (rawValue: string): unknown => {
  const trimmed = rawValue.trim();
  if (
    trimmed === "true" ||
    trimmed === "false" ||
    trimmed === "null" ||
    /^-?\d+(\.\d+)?$/.test(trimmed) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return rawValue;
    }
  }
  return rawValue;
};

export const setAppConfigKey = async (
  app: string,
  key: string,
  rawValue: string,
  options: AppConfigOptions & { readonly project?: boolean } = {},
): Promise<{ readonly file: string; readonly value: unknown }> => {
  const paths = getAppConfigPaths(app, options);
  const file = options.project ? paths.projectConfigFile : paths.userConfigFile;
  const existing = await readJsonObj(file);
  const value = parseConfigInputValue(rawValue);
  const next = { ...existing, [key]: value };

  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  await unlink(path.join(path.dirname(file), "__deleted", key)).catch(() => undefined);
  return { file, value };
};

export const unsetAppConfigKey = async (
  app: string,
  key: string,
  options: AppConfigOptions & { readonly project?: boolean } = {},
): Promise<{ readonly file: string }> => {
  const paths = getAppConfigPaths(app, options);
  const file = options.project ? paths.projectConfigFile : paths.userConfigFile;
  const existing = await readJsonObj(file);
  if (key in existing) {
    const { [key]: _removed, ...rest } = existing;
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(rest, null, 2)}\n`, "utf8");
  }
  if (options.project) {
    const tombDir = path.join(path.dirname(file), "__deleted");
    await mkdir(tombDir, { recursive: true });
    await writeFile(path.join(tombDir, key), "", "utf8");
  }
  return { file };
};
