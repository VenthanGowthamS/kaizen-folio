// Node globals the server code expects, for the browser bundle.
import { Buffer } from 'buffer';
export { Buffer };
export const process = { env: {}, argv: [], versions: {}, platform: 'browser', exit() {}, on() {}, cwd: () => '/', nextTick: (fn, ...a) => queueMicrotask(() => fn(...a)), emitWarning() {} };
