/**
 * Compose CLI tracers: stdout/stderr sinks + optional `--trace-file`.
 */

import {
  JsonLinesTracer,
  NullTracer,
  VerboseTracer,
  createJsonlTelemetrySink,
  type TelemetrySink,
  type Tracer,
  type WritableStream,
} from "../../index.js";

export interface ComposeCliTracerOptions {
  json?: boolean;
  verbose?: boolean;
  /** Append JSONL TraceEvents to this path. */
  traceFile?: string;
  stdout: WritableStream;
  stderr: WritableStream;
  /** Host-injected tracer (used when not json/verbose). */
  injected?: Tracer;
  onDropped?: (err: unknown) => void;
}

export interface ComposedCliTracer {
  tracer: Tracer;
  /** Present when `--trace-file` is set; flush before exit. */
  telemetry?: TelemetrySink;
}

export function composeCliTracer(
  opts: ComposeCliTracerOptions,
): ComposedCliTracer {
  let inner: Tracer;
  if (opts.json) {
    inner = new JsonLinesTracer(opts.stdout);
  } else if (opts.verbose) {
    inner = new VerboseTracer(opts.stderr);
  } else if (opts.injected) {
    inner = opts.injected;
  } else {
    inner = new NullTracer();
  }

  if (opts.traceFile === undefined || opts.traceFile.length === 0) {
    return { tracer: inner };
  }

  const telemetry = createJsonlTelemetrySink({
    filePath: opts.traceFile,
    inner,
    ...(opts.onDropped !== undefined ? { onDropped: opts.onDropped } : {}),
  });
  return { tracer: telemetry, telemetry };
}
