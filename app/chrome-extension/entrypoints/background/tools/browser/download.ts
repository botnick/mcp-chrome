import { createErrorResponse, ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from '@/common/tools';
import { sessionOf } from '../agent-workspace';
import { markReported, reportedIds } from './download-reported';

interface HandleDownloadParams {
  filenameContains?: string;
  timeoutMs?: number; // default 60000
  waitForComplete?: boolean; // default true
  sinceMs?: number; // also consider downloads started this long ago (default 60000, 0 = only ones still running or started later)
}

const DEFAULT_SINCE_MS = 60000;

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
        sessionId: sessionOf(args),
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
  sessionId?: string; // the list of downloads already reported is kept per session
}) {
  const { filenameContains, waitForComplete, timeoutMs, sinceMs, sessionId } = opts;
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
        if (out.state !== 'in_progress') await markReported(out.id, sessionId);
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
        if (item.state && item.state !== 'in_progress') await markReported(item.id, sessionId);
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
              void markReported(item.id, sessionId);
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
    // this session already reported is skipped (see download-reported.ts).
    const query: chrome.downloads.DownloadQuery = { orderBy: ['-startTime'] };
    if (sinceMs > 0) query.startedAfter = new Date(Date.now() - sinceMs).toISOString();
    else if (waitForComplete) query.state = 'in_progress';
    Promise.all([chrome.downloads.search(query), reportedIds(sessionId)])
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
          void markReported(hit.id, sessionId);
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
