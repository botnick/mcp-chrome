import { createErrorResponse, ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from '@/common/tools';

interface HandleDownloadParams {
  filenameContains?: string;
  timeoutMs?: number; // default 60000
  waitForComplete?: boolean; // default true
  sinceMs?: number; // also consider downloads started this long ago (default 60000, 0 = only ones still running or started later)
}

const DEFAULT_SINCE_MS = 60000;

/**
 * Finished downloads (complete or interrupted) this tool already reported. The search for downloads
 * that finished before the call skips them, so a call made before the next click (the flow that
 * always worked) waits for the new download instead of returning the previous one again. Kept in
 * storage.session because the service worker may sleep between two calls.
 */
const REPORTED_KEY = 'mcpReportedDownloads';
const MAX_REPORTED = 200;

async function reportedIds(): Promise<Set<number>> {
  try {
    const got = await chrome.storage.session.get(REPORTED_KEY);
    const ids = got?.[REPORTED_KEY];
    return new Set(Array.isArray(ids) ? (ids as number[]) : []);
  } catch {
    return new Set();
  }
}

async function markReported(id: number): Promise<void> {
  try {
    const ids = [...(await reportedIds())].filter((x) => x !== id);
    ids.push(id);
    await chrome.storage.session.set({ [REPORTED_KEY]: ids.slice(-MAX_REPORTED) });
  } catch {
    // storage unavailable: the next call may report this download again
  }
}

/**
 * Tool: wait for a download and return info
 */
class HandleDownloadTool extends BaseBrowserToolExecutor {
  readonly name = TOOL_NAMES.BROWSER.HANDLE_DOWNLOAD;

  async execute(args: HandleDownloadParams): Promise<ToolResult> {
    const filenameContains = String(args?.filenameContains || '').trim();
    const waitForComplete = args?.waitForComplete !== false;
    const timeoutMs = Math.max(1000, Math.min(Number(args?.timeoutMs ?? 60000), 300000));
    const sinceRaw = Number(args?.sinceMs ?? DEFAULT_SINCE_MS);
    const sinceMs = Math.max(
      0,
      Math.min(Number.isFinite(sinceRaw) ? sinceRaw : DEFAULT_SINCE_MS, 600000),
    );

    try {
      const result = await waitForDownload({
        filenameContains,
        waitForComplete,
        timeoutMs,
        sinceMs,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify({ success: true, download: result }) }],
        isError: false,
      };
    } catch (e: any) {
      return createErrorResponse(`Handle download failed: ${e?.message || String(e)}`);
    }
  }
}

async function waitForDownload(opts: {
  filenameContains?: string;
  waitForComplete: boolean;
  timeoutMs: number;
  sinceMs: number;
}) {
  const { filenameContains, waitForComplete, timeoutMs, sinceMs } = opts;
  return new Promise<any>((resolve, reject) => {
    let timer: any = null;
    let tracked: number | undefined; // the download we are waiting on, so only its failure ends the wait
    const onError = (err: any) => {
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const cleanup = () => {
      try {
        if (timer) clearTimeout(timer);
      } catch {}
      try {
        chrome.downloads.onCreated.removeListener(onCreated);
      } catch {}
      try {
        chrome.downloads.onChanged.removeListener(onChanged);
      } catch {}
    };
    const matches = (item: chrome.downloads.DownloadItem) => {
      if (!filenameContains) return true;
      const name = (item.filename || '').split(/[/\\]/).pop() || '';
      return name.includes(filenameContains) || (item.url || '').includes(filenameContains);
    };
    const fulfill = async (item: chrome.downloads.DownloadItem, alreadyFinished = false) => {
      // try to fill more details via downloads.search
      try {
        const [found] = await chrome.downloads.search({ id: item.id });
        const out = found || item;
        cleanup();
        if (out.state !== 'in_progress') await markReported(out.id);
        resolve({
          id: out.id,
          filename: out.filename,
          url: out.url,
          mime: (out as any).mime || undefined,
          fileSize: out.fileSize ?? out.totalBytes ?? undefined,
          state: out.state,
          danger: out.danger,
          startTime: out.startTime,
          endTime: (out as any).endTime || undefined,
          exists: (out as any).exists,
          ...(alreadyFinished ? { alreadyFinished: true } : {}),
        });
        return;
      } catch {
        cleanup();
        if (item.state && item.state !== 'in_progress') await markReported(item.id);
        resolve({
          id: item.id,
          filename: item.filename,
          url: item.url,
          state: item.state,
          ...(alreadyFinished ? { alreadyFinished: true } : {}),
        });
      }
    };
    const onCreated = (item: chrome.downloads.DownloadItem) => {
      try {
        if (!matches(item)) return;
        if (tracked === undefined) tracked = item.id;
        if (!waitForComplete) {
          fulfill(item);
        }
      } catch {}
    };
    const onChanged = (delta: chrome.downloads.DownloadDelta) => {
      try {
        if (!delta || typeof delta.id !== 'number') return;
        // pull item and check
        chrome.downloads
          .search({ id: delta.id })
          .then((arr) => {
            const item = arr && arr[0];
            if (!item) return;
            if (!matches(item)) return;
            if (waitForComplete && item.state === 'complete') fulfill(item);
            else if (item.state === 'interrupted' && item.id === tracked) {
              void markReported(item.id);
              onError(
                new Error(
                  `Download ${item.id} was interrupted (${item.error || 'unknown reason'})`,
                ),
              );
            }
          })
          .catch(() => {});
      } catch {}
    };
    chrome.downloads.onCreated.addListener(onCreated);
    chrome.downloads.onChanged.addListener(onChanged);
    timer = setTimeout(() => onError(new Error('Download wait timed out')), timeoutMs);
    // Downloads that are already running or finished: a click that finished before this call (a download
    // usually completes within a second) must still be found. The newest match wins; a finished one
    // this tool already reported is skipped (see REPORTED_KEY).
    const query: chrome.downloads.DownloadQuery = { orderBy: ['-startTime'] };
    if (sinceMs > 0) query.startedAfter = new Date(Date.now() - sinceMs).toISOString();
    else if (waitForComplete) query.state = 'in_progress';
    Promise.all([chrome.downloads.search(query), reportedIds()])
      .then(([arr, reported]) => {
        const hit = (arr || []).find(
          (d) =>
            matches(d) &&
            !(d.state !== 'in_progress' && reported.has(d.id)) &&
            (d.state !== 'complete' || d.exists !== false),
        );
        if (!hit) return;
        if (!waitForComplete) return void fulfill(hit, hit.state === 'complete');
        if (hit.state === 'complete') return void fulfill(hit, true);
        if (hit.state === 'interrupted') {
          void markReported(hit.id);
          return onError(
            new Error(`Download ${hit.id} was interrupted (${hit.error || 'unknown reason'})`),
          );
        }
        tracked = hit.id; // still running: its onChanged event finishes the wait
      })
      .catch(() => {});
  });
}

export const handleDownloadTool = new HandleDownloadTool();
