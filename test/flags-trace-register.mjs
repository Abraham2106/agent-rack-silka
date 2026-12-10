// Registers the load-trace hooks; the trace file path comes from the
// SILKA_FLAG_TRACE_FILE env var of the spawning test process.
import { register } from 'node:module';

register('./flags-trace-hooks.mjs', import.meta.url, {
  data: { traceFile: process.env.SILKA_FLAG_TRACE_FILE ?? null },
});
