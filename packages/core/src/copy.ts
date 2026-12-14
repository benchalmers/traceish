export const TRACEISH_COPY = {
  cliDescription:
    "Local-first JSONL observability, provenance propagation, hconfig instrumentation, and plugish lenses",
  ingestWriteOnlyError: "Ingest endpoint is write-only; use query endpoint to read events",
  invalidFrame: (detail: string) => `Invalid JSONL frame: ${detail}`,
  lensNotFound: (name: string) => `Traceish lens not found: ${name}`,
  lensMissingFactory: (modPath: string) =>
    `Lens module "${modPath}" must export createTraceishLens() or default lens`,
  redactedValue: "[REDACTED]",
} as const;
