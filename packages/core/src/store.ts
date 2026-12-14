import { appendFile, mkdir, readdir, readFile, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { encodeJsonlFrame, TraceishEventSchema, type QueryRequest, type TraceishEvent } from "./protocol.js";

export interface JsonlStoreOptions {
  readonly logDir: string;
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
  readonly maxAgeHours?: number;
}

export interface JsonlStore {
  readonly append: (event: TraceishEvent) => Promise<void>;
  readonly listFiles: () => Promise<ReadonlyArray<string>>;
  readonly query: (filter: Partial<QueryRequest>) => Promise<ReadonlyArray<TraceishEvent>>;
}

const hourKey = (isoTs: string): string => {
  const d = new Date(isoTs);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}`;
};

const matchGlob = (pattern: string, value: string): boolean => {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(value);
};

export const matchesQueryFilter = (
  event: TraceishEvent,
  filter: Partial<QueryRequest>,
): boolean => {
  if (filter.trace && event.trace !== filter.trace) return false;
  if (filter.session && event.session !== filter.session) return false;
  if (filter.origin && event.origin !== filter.origin) return false;
  if (filter.host && event.host !== filter.host) return false;
  if (filter.app && event.app !== filter.app) return false;
  if (filter.typeGlob && !matchGlob(filter.typeGlob, event.type)) return false;
  if (filter.since && Date.parse(event.ts) < Date.parse(filter.since)) return false;
  if (filter.until && Date.parse(event.ts) > Date.parse(filter.until)) return false;
  return true;
};

export const createJsonlStore = (options: JsonlStoreOptions): JsonlStore => {
  const maxFileBytes = options.maxFileBytes ?? 100 * 1024 * 1024;
  const maxTotalBytes = options.maxTotalBytes ?? 1024 * 1024 * 1024;
  const maxAgeMs = (options.maxAgeHours ?? 168) * 3600 * 1000;
  let writeChain = Promise.resolve();

  const listFiles = async (): Promise<ReadonlyArray<string>> => {
    try {
      const entries = await readdir(options.logDir);
      return entries
        .filter((f) => f.endsWith(".jsonl"))
        .sort()
        .map((f) => path.join(options.logDir, f));
    } catch {
      return [];
    }
  };

  const resolveActiveFile = async (ts: string, lineBytes: number): Promise<string> => {
    const prefix = hourKey(ts);
    const existing = (await listFiles()).filter((f) => path.basename(f).startsWith(prefix));
    const latest = existing.at(-1);
    if (!latest) {
      return path.join(options.logDir, `${prefix}.jsonl`);
    }
    const info = await stat(latest);
    if (info.size + lineBytes <= maxFileBytes) {
      return latest;
    }
    const suffix = String(existing.length).padStart(2, "0");
    return path.join(options.logDir, `${prefix}-${suffix}.jsonl`);
  };

  const pruneOldFiles = async (): Promise<void> => {
    const files = await listFiles();
    const metas = await Promise.all(
      files.map(async (file) => ({ file, info: await stat(file) })),
    );
    const cutoff = Date.now() - maxAgeMs;
    const remaining: typeof metas = [];

    for (const item of metas) {
      if (item.info.mtimeMs < cutoff) {
        await unlink(item.file).catch(() => undefined);
      } else {
        remaining.push(item);
      }
    }

    let total = remaining.reduce((sum, item) => sum + item.info.size, 0);
    while (total > maxTotalBytes && remaining.length > 1) {
      const oldest = remaining.shift();
      if (!oldest) break;
      total -= oldest.info.size;
      await unlink(oldest.file).catch(() => undefined);
    }
  };

  const append = (event: TraceishEvent): Promise<void> => {
    const next = writeChain.then(async () => {
      await mkdir(options.logDir, { recursive: true });
      const line = encodeJsonlFrame(event);
      const target = await resolveActiveFile(event.ts, Buffer.byteLength(line, "utf8"));
      await appendFile(target, line, "utf8");
      await pruneOldFiles();
    });
    writeChain = next.catch(() => undefined);
    return next;
  };

  const query = async (filter: Partial<QueryRequest>): Promise<ReadonlyArray<TraceishEvent>> => {
    const files = await listFiles();
    const matched: TraceishEvent[] = [];
    for (const file of files) {
      const content = await readFile(file, "utf8").catch(() => "");
      for (const raw of content.split("\n")) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        try {
          const ev = TraceishEventSchema.parse(JSON.parse(trimmed));
          if (matchesQueryFilter(ev, filter)) {
            matched.push(ev);
          }
        } catch {
          // Skip malformed lines cleanly
        }
      }
    }
    return filter.limit ? matched.slice(-filter.limit) : matched;
  };

  return { append, listFiles, query };
};
