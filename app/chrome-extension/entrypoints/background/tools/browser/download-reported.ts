/**
 * Finished downloads (complete or interrupted) that chrome_handle_download already reported, kept per
 * MCP session (a call without a session shares one list). Each session therefore gets a download once, even
 * when another session was given the same file earlier. Kept in storage.session because the service worker
 * may sleep between two calls.
 */
const KEY = 'mcpReportedDownloads';
const MAX_PER_LIST = 200;
const MAX_LISTS = 64;
const SHARED = '';

type Store = Record<string, number[]>;

let chain: Promise<unknown> = Promise.resolve();
/** Read-modify-write steps run one after another, so two sessions marking at once lose nothing. */
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const next = chain.then(fn, fn);
  chain = next.catch(() => undefined);
  return next;
}

async function load(): Promise<Store> {
  try {
    const got = (await chrome.storage.session.get(KEY))?.[KEY];
    if (Array.isArray(got)) return { [SHARED]: got as number[] }; // list of the older, shared format
    return got && typeof got === 'object' ? (got as Store) : {};
  } catch {
    return {};
  }
}

async function save(store: Store): Promise<void> {
  try {
    await chrome.storage.session.set({ [KEY]: store });
  } catch {
    // storage unavailable: the next call may report a download again
  }
}

export async function reportedIds(sessionId?: string): Promise<Set<number>> {
  return new Set((await load())[sessionId || SHARED] ?? []);
}

export function markReported(id: number, sessionId?: string): Promise<void> {
  return exclusive(async () => {
    const store = await load();
    const key = sessionId || SHARED;
    const ids = (store[key] ?? []).filter((x) => x !== id);
    ids.push(id);
    delete store[key]; // re-insert: the most recently used list is the last key
    store[key] = ids.slice(-MAX_PER_LIST);
    const keys = Object.keys(store);
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_LISTS))) {
      if (k !== SHARED) delete store[k];
    }
    await save(store);
  });
}

/** The session ended: its list is no longer needed. */
export function forgetReported(sessionId: string): Promise<void> {
  return exclusive(async () => {
    const store = await load();
    if (!(sessionId in store)) return;
    delete store[sessionId];
    await save(store);
  });
}

/** Keep the lists of the live sessions (and the shared one) only. */
export function pruneReported(aliveSessionIds: Iterable<string>): Promise<void> {
  return exclusive(async () => {
    const store = await load();
    const alive = new Set(aliveSessionIds);
    let changed = false;
    for (const k of Object.keys(store)) {
      if (k !== SHARED && !alive.has(k)) {
        delete store[k];
        changed = true;
      }
    }
    if (changed) await save(store);
  });
}
