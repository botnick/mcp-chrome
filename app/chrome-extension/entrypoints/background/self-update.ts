/**
 * Update the extension without restarting Chrome.
 *
 * Chrome downloads a new version in the background but only swaps it in when the browser restarts
 * or the extension reloads. `runtime.onUpdateAvailable` tells us one is waiting: we reload as soon
 * as no tool call is running (a call in flight would be cut off), and the server can ask for a
 * check right now (`check_update`, see POST /internal/check-update on the server).
 * Session state (which tab belongs to which MCP session) is kept across the reload by
 * agent-workspace.ts, which mirrors it into chrome.storage.local.
 */

let inflight = 0;
let pending: string | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

/** Quiet time with no call in flight before the reload happens. */
export const RELOAD_QUIET_MS = 1500;

/** Pure decision, kept separate so it can be tested: reload now? */
export function shouldReloadNow(
  pendingVersion: string | undefined,
  inflightCalls: number,
): boolean {
  return !!pendingVersion && inflightCalls === 0;
}

export function callStarted(): void {
  inflight++;
}

export function callEnded(): void {
  inflight = Math.max(0, inflight - 1);
  maybeReload();
}

function maybeReload(): void {
  if (!shouldReloadNow(pending, inflight)) return;
  if (timer) clearTimeout(timer);
  // Wait a little: calls often come in bursts, and a reload between two of them is harmless but a
  // reload in the middle of one is not.
  timer = setTimeout(() => {
    timer = undefined;
    if (shouldReloadNow(pending, inflight)) {
      console.log(`[SelfUpdate] reloading for version ${pending}`);
      chrome.runtime.reload();
    }
  }, RELOAD_QUIET_MS);
}

/** Ask Chrome to check for an update now. */
export async function checkForUpdate(): Promise<string> {
  try {
    const r = await chrome.runtime.requestUpdateCheck();
    const status = (r as any)?.status ?? (Array.isArray(r) ? r[0] : undefined);
    console.log('[SelfUpdate] update check:', status);
    return String(status);
  } catch (e) {
    console.warn('[SelfUpdate] update check failed', e);
    return 'error';
  }
}

export function initSelfUpdate(): void {
  chrome.runtime.onUpdateAvailable.addListener((details) => {
    pending = details?.version ?? 'unknown';
    console.log(`[SelfUpdate] version ${pending} is ready`);
    maybeReload();
  });
}
