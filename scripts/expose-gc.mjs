/**
 * Test preload: makes `globalThis.gc()` available inside the Vitest fork
 * workers. Vitest spawns workers with their own `execArgv`, so a flag on the
 * parent process does not carry over; exporting `NODE_OPTIONS` does, because
 * Node appends it to every child it launches. The stability suite calls
 * `globalThis.gc()` between mount/destroy cycles to measure retained heap.
 */
const env = globalThis.process?.env;
if (env) {
  env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --expose-gc`.trim();
}
