/* PikaJieQi Web Worker host (single-threaded WASM build).
 *
 * Protocol (see src/ai/pika/client.ts):
 *   main → worker  { type: 'init', jsUrl, wasmUrl }
 *   worker → main  { type: 'ready' } | { type: 'error', error }
 *   main → worker  { type: 'command', command }
 *   worker → main  { type: 'line', line } | { type: 'stderr', line }
 */
let command = null;
let ready = false;

self.addEventListener('message', async (event) => {
  const message = event.data || {};

  if (message.type === 'init') {
    try {
      importScripts(message.jsUrl);
      const factory = self.PikaJieQi;
      if (typeof factory !== 'function') {
        throw new Error('PikaJieQi factory missing after script load');
      }
      const module = await factory({
        locateFile: (file) => (file.endsWith('.wasm') ? message.wasmUrl : file),
        print: (line) => self.postMessage({ type: 'line', line: String(line) }),
        printErr: (line) => self.postMessage({ type: 'stderr', line: String(line) }),
      });
      const initialize = module.cwrap('pikajieqi_initialize', null, []);
      command = module.cwrap('pikajieqi_command', null, ['string']);
      initialize();
      ready = true;
      self.postMessage({ type: 'ready' });
    } catch (error) {
      self.postMessage({
        type: 'error',
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  if (message.type === 'command' && typeof message.command === 'string') {
    if (!ready || !command) {
      self.postMessage({ type: 'error', error: 'PikaJieQi worker is not ready' });
      return;
    }
    try {
      command(message.command);
    } catch (error) {
      self.postMessage({
        type: 'error',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
});
