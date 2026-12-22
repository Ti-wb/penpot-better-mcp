import { AsyncLocalStorage } from 'node:async_hooks';

/** Aborts when the MCP client disconnects. Lets queued work notice that nobody is waiting. */
export const requestSignal = new AsyncLocalStorage<AbortSignal>();
