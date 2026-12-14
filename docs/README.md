# `traceish`

Local-first JSONL observability, provenance propagation, `hconfig` dynamic instrumentation, `plugish` lenses, and multi-machine `ishproxy` streaming for Windows and Linux (no `fuseish` required).

## CLI

- `traceishd` — Run the local collector with split write-only ingest and permission-filtered query/tail endpoints.
- `traceish emit` — Write a structured JSONL event (or batch from `stdin`) to the write-only ingest endpoint.
- `traceish run -- <cmd> [args...]` — Run a command with `ISH_TRACE` / `ISH_PARENT` / `ISH_SESSION` / `ISH_ORIGIN` provenance propagation and `proc.start`/`proc.exit` spans.
- `traceish tail [--lens <name|path>] [--remote <ws-url|local>] [--follow]` — Stream permission-filtered events through a `plugish` lens.
- `traceish query [--since <dur>] [--until <dur>] [--type <glob>] [--limit <n>]` — Query historical JSONL logs.
- `traceish init bash|powershell` — Print shell hook snippets for provenance & command tracing.
