import { createErrorResponse, ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from '@/common/tools';
import { captureFrameOnAction, isAutoCaptureActive } from './gif-recorder';
import { buildUrlPatterns, normalizeNavigateUrl } from '../tool-guards';
import {
  getAgentTab,
  NO_SESSION_NAV_TAB_MESSAGE,
  agentOwnedTabs,
  closeAgentTabs,
  isAgentGroupTab,
  openAgentTab,
  openSessionTab,
  sessionHadTab,
  sessionOf,
  setAgentTab,
  tabOwner,
  windowOwner,
} from '../agent-workspace';

/**
 * The tab as it is once a navigation has committed. chrome.tabs.update/reload/goBack return
 * before the page changes, so chrome.tabs.get right after them still shows the old URL.
 * Waits (bounded) until the URL differs from `before` with no pending navigation, or the tab
 * went through loading and is complete; gives up early when nothing starts loading (same-URL
 * no-op) and after `timeoutMs` for pages that never finish, returning the tab as it is then.
 */
export async function settledTab(
  tabId: number,
  before: { url?: string },
  timeoutMs = 8000,
): Promise<chrome.tabs.Tab> {
  const start = Date.now();
  let sawLoading = false;
  for (;;) {
    const tab = await chrome.tabs.get(tabId);
    const pending = !!tab.pendingUrl;
    if (pending || tab.status === 'loading') sawLoading = true;
    const changed = (tab.url || '') !== (before.url || '');
    const elapsed = Date.now() - start;
    if (!pending && changed && (tab.status === 'complete' || elapsed > 3000)) return tab;
    if (!pending && !changed && sawLoading && tab.status === 'complete') return tab;
    if (!sawLoading && !changed && elapsed > 800) return tab;
    if (elapsed > timeoutMs) return tab;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** `{tabId, url}` of each tab of a freshly created window, after their first navigation commits. */
async function settledTabs(tabs?: chrome.tabs.Tab[]): Promise<{ tabId?: number; url?: string }[]> {
  return Promise.all(
    (tabs || []).map(async (t) => {
      const tab = t.id ? await settledTab(t.id, { url: t.url }) : t;
      return { tabId: tab.id, url: tab.url || tab.pendingUrl };
    }),
  );
}

/**
 * Move one step in a tab's history. chrome.tabs.goBack/goForward can answer "Cannot find a next
 * page in history" for a tab that does have history (seen on tabs the extension navigated), so on
 * that error the page itself is asked (history.go) and the move is confirmed by the tab's URL or
 * history position changing. Returns false when there is genuinely nowhere to go.
 */
async function goInHistory(tabId: number, delta: 1 | -1): Promise<boolean> {
  try {
    await (delta === 1 ? chrome.tabs.goForward(tabId) : chrome.tabs.goBack(tabId));
    return true;
  } catch (e) {
    console.warn(
      `chrome.tabs.${delta === 1 ? 'goForward' : 'goBack'} failed, using history.go:`,
      e,
    );
  }
  const probe = async () =>
    (
      await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: () => `${location.href}|${history.length}`,
      })
    )[0]?.result as string | undefined;
  const before = await probe();
  await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: (d: number) => history.go(d),
    args: [delta],
  });
  for (let i = 0; i < 15; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    try {
      if ((await probe()) !== before) return true;
    } catch {
      return true; // the page is navigating: the old document is gone
    }
  }
  return false;
}

/**
 * chrome.tabs.query with match patterns. One invalid pattern makes the whole query throw,
 * so retry pattern by pattern, and as a last resort compare hosts manually.
 */
async function queryTabsByPatterns(patterns: string[], rawUrl: string): Promise<chrome.tabs.Tab[]> {
  try {
    return await chrome.tabs.query({ url: patterns });
  } catch (e) {
    console.warn('tabs.query with URL patterns failed, retrying individually:', e);
  }
  const found = new Map<number, chrome.tabs.Tab>();
  let anyOk = false;
  for (const p of patterns) {
    try {
      for (const t of await chrome.tabs.query({ url: p }))
        if (t.id !== undefined) found.set(t.id, t);
      anyOk = true;
    } catch {
      // invalid pattern: skip
    }
  }
  if (anyOk) return Array.from(found.values());
  let host = '';
  try {
    host = new URL(rawUrl).host.replace(/^www\./, '').toLowerCase();
  } catch {
    return [];
  }
  const all = await chrome.tabs.query({});
  return all.filter((t) => {
    try {
      return !!t.url && new URL(t.url).host.replace(/^www\./, '').toLowerCase() === host;
    } catch {
      return false;
    }
  });
}

// Default window dimensions
const DEFAULT_WINDOW_WIDTH = 1280;
const DEFAULT_WINDOW_HEIGHT = 720;

interface NavigateToolParams {
  url?: string;
  newWindow?: boolean;
  width?: number;
  height?: number;
  refresh?: boolean;
  tabId?: number;
  windowId?: number;
  newTab?: boolean; // session only: open the URL in an extra tab of the session's own window, leave its other tabs as they are
  background?: boolean; // default true: do not activate tab or focus window. Pass false to explicitly bring the tab/window to the foreground.
}

/** Did a different session open this tab (is it in that session's list)? */
async function openedByAnotherSession(tabId: number, sessionId: string): Promise<boolean> {
  const owner = await tabOwner(tabId);
  return !!owner && owner !== sessionId;
}

/**
 * Tool for navigating to URLs in browser tabs or windows
 */
class NavigateTool extends BaseBrowserToolExecutor {
  readonly name = TOOL_NAMES.BROWSER.NAVIGATE;

  /**
   * Trigger GIF auto-capture after successful navigation
   */
  private async triggerAutoCapture(tabId: number, url?: string): Promise<void> {
    if (!isAutoCaptureActive(tabId)) {
      return;
    }
    try {
      await captureFrameOnAction(tabId, { type: 'navigate', url });
    } catch (error) {
      console.warn('[NavigateTool] Auto-capture failed:', error);
    }
  }

  /**
   * Tab for refresh / back / forward when the call may name none (no tabId, no windowId).
   * A session that has a tab acts on it. A session that never had one acts on the tab the user
   * is looking at, as before sessions existed ("refresh this page"). A session whose tabs were
   * all closed fails instead: it meant its own tab, and must not reload or move the user's.
   */
  private async resolveNavTab(
    args: NavigateToolParams,
    sid: string | undefined,
  ): Promise<chrome.tabs.Tab> {
    if (sid && args.tabId === undefined && args.windowId === undefined) {
      const own = await getAgentTab(sid);
      if (own) return own;
      if (await sessionHadTab(sid)) throw new Error(NO_SESSION_NAV_TAB_MESSAGE);
    }
    return this.resolveTab(args);
  }

  async execute(args: NavigateToolParams): Promise<ToolResult> {
    const {
      newWindow = false,
      width,
      height,
      url: rawUrl,
      refresh = false,
      tabId,
      windowId,
      newTab = false,
    } = args;
    const background = this.resolveBackground(args.background);
    const url = typeof rawUrl === 'string' ? normalizeNavigateUrl(rawUrl) : rawUrl;
    // MCP session of the caller: its own agent tab is the only tab a call without tabId may touch.
    const sid = sessionOf(args);

    console.log(
      `Attempting to ${refresh ? 'refresh current tab' : `open URL: ${url}`} with options:`,
      args,
    );

    try {
      // Handle refresh option first
      if (refresh) {
        console.log('Refreshing current active tab');
        const targetTab = await this.resolveNavTab(args, sid);
        if (!targetTab.id) return createErrorResponse('No target tab found to refresh');
        const beforeRefresh = { url: targetTab.url };
        await chrome.tabs.reload(targetTab.id);

        console.log(`Refreshed tab ID: ${targetTab.id}`);

        // Updated tab information once the reload has finished
        const updatedTab = await settledTab(targetTab.id, beforeRefresh);

        // Trigger auto-capture on refresh
        await this.triggerAutoCapture(updatedTab.id!, updatedTab.url);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                message: 'Successfully refreshed current tab',
                tabId: updatedTab.id,
                windowId: updatedTab.windowId,
                url: updatedTab.url,
              }),
            },
          ],
          isError: false,
        };
      }

      // Validate that url is provided when not refreshing
      if (!url) {
        return createErrorResponse('URL parameter is required when refresh is not true');
      }

      // Handle history navigation: url="back" or url="forward"
      if (url === 'back' || url === 'forward') {
        const targetTab = await this.resolveNavTab(args, sid);
        if (!targetTab.id) {
          return createErrorResponse('No target tab found for history navigation');
        }

        // Respect background flag for focus behavior
        await this.ensureFocus(targetTab, {
          activate: background !== true,
          focusWindow: background !== true,
        });

        const beforeMove = { url: (await chrome.tabs.get(targetTab.id)).url };
        const moved = await goInHistory(targetTab.id, url === 'forward' ? 1 : -1);
        if (!moved) {
          return createErrorResponse(
            `No ${url === 'forward' ? 'next' : 'previous'} page in this tab's history (tab ${targetTab.id}).`,
          );
        }
        console.log(`Navigated ${url} in tab ID: ${targetTab.id}`);

        const updatedTab = await settledTab(targetTab.id, beforeMove);

        // Trigger auto-capture on history navigation
        await this.triggerAutoCapture(updatedTab.id!, updatedTab.url);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                message: `Successfully navigated ${url} in browser history`,
                tabId: updatedTab.id,
                windowId: updatedTab.windowId,
                url: updatedTab.url,
              }),
            },
          ],
          isError: false,
        };
      }

      // 1. Check if URL is already open
      // Prefer Chrome's URL match patterns for robust matching (host/path variations)
      console.log(`Checking if URL is already open: ${url}`);

      // Build robust match patterns from the provided URL (www/no-www, http/https variants;
      // no bogus www. variant for IP addresses / localhost).
      const urlPatterns = buildUrlPatterns(url);
      const candidateTabs = await queryTabsByPatterns(urlPatterns, url);
      console.log(`Found ${candidateTabs.length} matching tabs with patterns:`, urlPatterns);

      // Prefer strict match when user specifies a concrete path/query.
      // Only fall back to host-level activation when the target is site root.
      const pickBestMatch = (target: string, tabsToPick: chrome.tabs.Tab[]) => {
        let targetUrl: URL | undefined;
        try {
          targetUrl = new URL(target);
        } catch {
          // Not a fully-qualified URL; cannot do structured comparison
          return tabsToPick[0];
        }

        const normalizePath = (p: string) => {
          if (!p) return '/';
          // Ensure leading slash
          const withLeading = p.startsWith('/') ? p : `/${p}`;
          // Remove trailing slash except when root
          return withLeading !== '/' && withLeading.endsWith('/')
            ? withLeading.slice(0, -1)
            : withLeading;
        };

        const hostBase = (h: string) => h.replace(/^www\./, '').toLowerCase();
        const isRootTarget = normalizePath(targetUrl.pathname) === '/' && !targetUrl.search;
        const targetPath = normalizePath(targetUrl.pathname);
        const targetSearch = targetUrl.search || '';
        const targetHostBase = hostBase(targetUrl.host);

        let best: { tab?: chrome.tabs.Tab; score: number } = { score: -1 };

        for (const tab of tabsToPick) {
          const tabUrlStr = tab.url || '';
          let tabUrl: URL | undefined;
          try {
            tabUrl = new URL(tabUrlStr);
          } catch {
            continue;
          }

          const tabHostBase = hostBase(tabUrl.host);
          if (tabHostBase !== targetHostBase) continue;

          const tabPath = normalizePath(tabUrl.pathname);
          const tabSearch = tabUrl.search || '';

          // Scoring:
          // 3 - exact path match and (if target has query) exact query match
          // 2 - exact path match ignoring query (target without query)
          // 1 - same host, any path (only if target is root)
          let score = -1;
          const pathEqual = tabPath === targetPath;
          const searchEqual = tabSearch === targetSearch;

          if (pathEqual && (targetSearch ? searchEqual : true)) {
            score = 3;
          } else if (pathEqual && !targetSearch) {
            score = 2;
          }

          if (score > best.score) {
            best = { tab, score };
            if (score === 3) break; // Cannot do better
          }
        }

        return best.tab;
      };

      const explicitTab = await this.tryGetTab(tabId);
      // Only reuse a matching tab that belongs to the agent (MCP group or its current tab):
      // returning one of the human's tabs would make later calls act in it.
      const agentTab = explicitTab ? null : await getAgentTab(sid);
      const ownCandidates: chrome.tabs.Tab[] = [];
      for (const t of candidateTabs) {
        // A session only reuses its own tab: another session's tab (also in the MCP group) is not ours.
        // newWindow/size from a session always opens a new window, never reuses a tab.
        if (sid && (newWindow || newTab || typeof width === 'number' || typeof height === 'number'))
          continue;
        if (t.id === agentTab?.id || (!sid && (await isAgentGroupTab(t)))) ownCandidates.push(t);
      }
      const existingTab = explicitTab || pickBestMatch(url, ownCandidates);
      if (existingTab?.id !== undefined) {
        console.log(
          `URL already open in Tab ID: ${existingTab.id}, Window ID: ${existingTab.windowId}`,
        );
        // An explicit tab is navigated to the url; a matching tab of the agent is only brought forward
        const navigated = !!explicitTab && typeof explicitTab.id === 'number';
        const beforeUrl = { url: existingTab.url };
        if (navigated) {
          await chrome.tabs.update(explicitTab!.id!, { url });
        }
        // Optionally bring to foreground based on background flag
        await this.ensureFocus(existingTab, {
          activate: background !== true,
          focusWindow: background !== true,
        });

        console.log(`Activated existing Tab ID: ${existingTab.id}`);
        // Get updated tab information and return it
        const updatedTab = navigated
          ? await settledTab(existingTab.id, beforeUrl)
          : await chrome.tabs.get(existingTab.id);
        await setAgentTab(existingTab.id, sid);

        // Trigger auto-capture on existing tab activation
        await this.triggerAutoCapture(updatedTab.id!, updatedTab.url);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                message: navigated
                  ? `Navigated tab ${updatedTab.id} to the URL`
                  : 'Activated existing tab (URL already open)',
                tabId: updatedTab.id,
                windowId: updatedTab.windowId,
                url: updatedTab.url,
              }),
            },
          ],
          isError: false,
        };
      }

      // A session works in windows of its own: with newWindow/width/height it opens another
      // window (unfocused unless background:false) at the size asked; otherwise it navigates its
      // current tab (when it is one of the agent's, i.e. in an MCP group), else opens a tab in its
      // latest window (the first call opens that window, unfocused). windowId is not used.
      if (sid) {
        let target: chrome.tabs.Tab;
        let message: string;
        if (newWindow || typeof width === 'number' || typeof height === 'number') {
          target = await openSessionTab(url, sid, {
            newWindow: true,
            width: typeof width === 'number' ? width : DEFAULT_WINDOW_WIDTH,
            height: typeof height === 'number' ? height : DEFAULT_WINDOW_HEIGHT,
            focused: background === false,
          });
          message = 'Opened URL in a new window of the session (MCP group)';
        } else if (
          newTab ||
          (typeof windowId === 'number' && (await windowOwner(windowId)) === sid)
        ) {
          // An extra tab in one of the session's own windows (the given windowId, else its latest);
          // the tabs it already has keep their URL. The new tab is the one in front.
          target = await openSessionTab(url, sid, {
            windowId: typeof windowId === 'number' ? windowId : undefined,
          });
          message = "Opened URL in a new tab of the session's own window (MCP group)";
        } else if (
          agentTab?.id !== undefined &&
          (await isAgentGroupTab(agentTab)) &&
          // The session's current tab can be one another live session opened (it named it by tabId):
          // a url is never loaded into that, the session opens a tab of its own instead.
          !(await openedByAnotherSession(agentTab.id, sid))
        ) {
          const before = { url: agentTab.url };
          await chrome.tabs.update(agentTab.id, { url });
          target = await settledTab(agentTab.id, before);
          message = `Navigated tab ${agentTab.id} (the session's tab, MCP group)`;
        } else {
          target = await openSessionTab(url, sid);
          message = "Opened URL in the session's own window (MCP group, not focused)";
        }
        if (target.id && message.startsWith('Opened')) {
          target = await settledTab(target.id, { url: target.url });
        }
        if (target.id) await this.triggerAutoCapture(target.id, target.url);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                message,
                tabId: target.id,
                windowId: target.windowId,
                url: target.url || target.pendingUrl,
              }),
            },
          ],
          isError: false,
        };
      }

      // 2. If URL is not already open, decide how to open it based on options
      const openInNewWindow = newWindow || typeof width === 'number' || typeof height === 'number';

      // Agent workspace (default): work in the agent's own background tab inside the "MCP"
      // tab group — never the human's active tab, never steal focus.
      if (!openInNewWindow && typeof windowId !== 'number' && background === true) {
        let target: chrome.tabs.Tab;
        let message: string;
        if (agentTab?.id !== undefined && (await isAgentGroupTab(agentTab))) {
          const before = { url: agentTab.url };
          await chrome.tabs.update(agentTab.id, { url });
          target = await settledTab(agentTab.id, before);
          message = `Navigated tab ${agentTab.id} (the agent's tab, MCP group, background)`;
        } else {
          target = await openAgentTab(url, sid);
          message = 'Opened URL in a new background tab in the "MCP" tab group';
        }
        if (target.id && message.startsWith('Opened')) {
          target = await settledTab(target.id, { url: target.url });
        }
        if (target.id) await this.triggerAutoCapture(target.id, target.url);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                message,
                tabId: target.id,
                windowId: target.windowId,
                url: target.url || target.pendingUrl,
              }),
            },
          ],
          isError: false,
        };
      }

      if (openInNewWindow) {
        console.log('Opening URL in a new window.');

        // Create new window
        const newWindow = await chrome.windows.create({
          url: url,
          width: typeof width === 'number' ? width : DEFAULT_WINDOW_WIDTH,
          height: typeof height === 'number' ? height : DEFAULT_WINDOW_HEIGHT,
          focused: background === true ? false : true,
        });

        if (newWindow && newWindow.id !== undefined) {
          console.log(`URL opened in new Window ID: ${newWindow.id}`);

          // Trigger auto-capture if the new window has a tab
          const firstTab = newWindow.tabs?.[0];
          if (firstTab?.id) await setAgentTab(firstTab.id, sid);
          if (firstTab?.id) {
            await this.triggerAutoCapture(firstTab.id, firstTab.url);
          }

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: true,
                  message: 'Opened URL in new window',
                  windowId: newWindow.id,
                  tabs: await settledTabs(newWindow.tabs),
                }),
              },
            ],
            isError: false,
          };
        }
      } else {
        console.log('Opening URL in the last active window.');
        // Try to open a new tab in the specified window, otherwise the most recently active window
        let targetWindow: chrome.windows.Window | null = null;
        if (typeof windowId === 'number') {
          targetWindow = await chrome.windows.get(windowId, { populate: false });
        }
        if (!targetWindow) {
          targetWindow = await chrome.windows.getLastFocused({ populate: false });
        }

        if (targetWindow && targetWindow.id !== undefined) {
          console.log(`Found target Window ID: ${targetWindow.id}`);

          const newTab = await chrome.tabs.create({
            url: url,
            windowId: targetWindow.id,
            active: background === true ? false : true,
          });
          if (background !== true) {
            await chrome.windows.update(targetWindow.id, { focused: true });
          }

          console.log(
            `URL opened in new Tab ID: ${newTab.id} in existing Window ID: ${targetWindow.id}`,
          );

          if (newTab.id) await setAgentTab(newTab.id, sid);
          const openedTab = newTab.id ? await settledTab(newTab.id, { url: newTab.url }) : newTab;
          // Trigger auto-capture on new tab
          if (newTab.id) {
            await this.triggerAutoCapture(newTab.id, openedTab.url);
          }

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: true,
                  message: 'Opened URL in new tab in existing window',
                  tabId: newTab.id,
                  windowId: targetWindow.id,
                  url: openedTab.url || openedTab.pendingUrl,
                }),
              },
            ],
            isError: false,
          };
        } else {
          // In rare cases, if there's no recently active window (e.g., browser just started with no windows)
          // Fall back to opening in a new window
          console.warn('No last focused window found, falling back to creating a new window.');

          const fallbackWindow = await chrome.windows.create({
            url: url,
            width: DEFAULT_WINDOW_WIDTH,
            height: DEFAULT_WINDOW_HEIGHT,
            focused: true,
          });

          if (fallbackWindow && fallbackWindow.id !== undefined) {
            console.log(`URL opened in fallback new Window ID: ${fallbackWindow.id}`);

            // Trigger auto-capture if fallback window has a tab
            const firstTab = fallbackWindow.tabs?.[0];
            if (firstTab?.id) await setAgentTab(firstTab.id, sid);
            if (firstTab?.id) {
              await this.triggerAutoCapture(firstTab.id, firstTab.url);
            }

            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    success: true,
                    message: 'Opened URL in new window',
                    windowId: fallbackWindow.id,
                    tabs: await settledTabs(fallbackWindow.tabs),
                  }),
                },
              ],
              isError: false,
            };
          }
        }
      }

      // If all attempts fail, return a generic error
      return createErrorResponse('Failed to open URL: Unknown error occurred');
    } catch (error) {
      if (chrome.runtime.lastError) {
        console.error(`Chrome API Error: ${chrome.runtime.lastError.message}`, error);
        return createErrorResponse(`Chrome API Error: ${chrome.runtime.lastError.message}`);
      } else {
        console.error('Error in navigate:', error);
        return createErrorResponse(
          `Error navigating to URL: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}
export const navigateTool = new NavigateTool();

const LAST_WINDOW_MESSAGE =
  'Refused: closing these tabs would leave no normal browser window, which closes Chrome and ' +
  'disconnects every agent. Keep at least one other tab open.';

/** Would closing these tabs leave Chrome without a single normal window (= Chrome quits)? */
async function wouldCloseEveryWindow(tabIds: number[]): Promise<boolean> {
  const closing = new Set(tabIds);
  const windows = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
  if (windows.length === 0) return false;
  return !windows.some((w) => (w.tabs ?? []).some((t) => t.id !== undefined && !closing.has(t.id)));
}

interface CloseTabsToolParams {
  tabIds?: number[];
  url?: string;
}

/**
 * Tool for closing browser tabs
 */
class CloseTabsTool extends BaseBrowserToolExecutor {
  readonly name = TOOL_NAMES.BROWSER.CLOSE_TABS;

  async execute(args: CloseTabsToolParams): Promise<ToolResult> {
    const { tabIds, url } = args;
    const sid = sessionOf(args);
    let urlPattern = url;
    console.log(`Attempting to close tabs with options:`, args);

    try {
      // If URL is provided, close all tabs matching that URL
      if (urlPattern) {
        console.log(`Searching for tabs with URL: ${url}`);
        try {
          // Build a proper Chrome match pattern from a concrete URL.
          // If caller already provided a match pattern with '*', use as-is.
          if (!urlPattern.includes('*')) {
            // Ignore search/hash; match by origin + pathname prefix.
            // Use URL to normalize; fallback to simple suffixing when parsing fails.
            try {
              const u = new URL(urlPattern);
              const basePath = u.pathname || '/';
              const pathWithWildcard = basePath.endsWith('/') ? `${basePath}*` : `${basePath}/*`;
              urlPattern = `${u.protocol}//${u.host}${pathWithWildcard}`;
            } catch {
              // Not a fully-qualified URL; ensure it ends with wildcard
              urlPattern = urlPattern.endsWith('/') ? `${urlPattern}*` : `${urlPattern}/*`;
            }
          }
        } catch {
          // Best-effort: ensure we have some wildcard
          urlPattern = urlPattern.endsWith('*')
            ? urlPattern
            : urlPattern.endsWith('/')
              ? `${urlPattern}*`
              : `${urlPattern}/*`;
        }

        const tabs = await chrome.tabs.query({ url: urlPattern });

        if (!tabs || tabs.length === 0) {
          console.log(`No tabs found with URL pattern: ${urlPattern}`);
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: false,
                  message: `No tabs found with URL pattern: ${urlPattern}`,
                  closedCount: 0,
                }),
              },
            ],
            isError: false,
          };
        }

        console.log(`Found ${tabs.length} tabs with URL pattern: ${urlPattern}`);
        // A session closes only its own tabs (never the user's, never another session's);
        // without a session the match is as loose as upstream.
        const mine = sid ? await agentOwnedTabs(tabs, sid) : tabs;
        const tabIdsToClose = mine
          .map((t) => t.id)
          .filter((id): id is number => typeof id === 'number');
        const others = tabs.length - tabIdsToClose.length;

        if (tabIdsToClose.length === 0) {
          return createErrorResponse(
            others > 0
              ? "Refused: the tabs matching this url are not this session's own (the user's or another session's)."
              : 'Found tabs but could not get their IDs',
          );
        }
        if (await wouldCloseEveryWindow(tabIdsToClose)) {
          return createErrorResponse(LAST_WINDOW_MESSAGE);
        }

        await closeAgentTabs(tabIdsToClose);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                message: `Closed ${tabIdsToClose.length} tabs with URL: ${url}`,
                closedCount: tabIdsToClose.length,
                closedTabIds: tabIdsToClose,
                ...(others > 0 ? { notOwnedSkipped: others } : {}),
              }),
            },
          ],
          isError: false,
        };
      }

      // If tabIds are provided, close those tabs
      if (tabIds && tabIds.length > 0) {
        console.log(`Closing tabs with IDs: ${tabIds.join(', ')}`);

        // Verify that all tabIds exist
        const existingTabs = await Promise.all(
          tabIds.map(async (tabId) => {
            try {
              return await chrome.tabs.get(tabId);
            } catch (error) {
              console.warn(`Tab with ID ${tabId} not found`);
              return null;
            }
          }),
        );

        // Explicit tab ids are an explicit intent: any tab may be closed (as upstream), subject only
        // to the last-window guard below.
        const validTabIds = existingTabs
          .filter((tab): tab is chrome.tabs.Tab => tab !== null)
          .map((tab) => tab.id)
          .filter((id): id is number => typeof id === 'number');

        if (validTabIds.length === 0) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: false,
                  message: 'None of the provided tab IDs exist',
                  closedCount: 0,
                }),
              },
            ],
            isError: true,
          };
        }

        if (await wouldCloseEveryWindow(validTabIds)) {
          return createErrorResponse(LAST_WINDOW_MESSAGE);
        }

        await closeAgentTabs(validTabIds);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                message: `Closed ${validTabIds.length} tabs`,
                closedCount: validTabIds.length,
                closedTabIds: validTabIds,
                invalidTabIds: tabIds.filter((id) => !validTabIds.includes(id)),
              }),
            },
          ],
          isError: false,
        };
      }

      // No tabIds or URL: close the agent's own tab (the caller's own, for a session) — never
      // the user's active tab and never another session's tab.
      const activeTab = await getAgentTab(sid);
      if (!activeTab || !activeTab.id || !(await isAgentGroupTab(activeTab))) {
        return createErrorResponse(
          'No agent-owned ("MCP" group) tab to close. Pass tabIds (see get_windows_and_tabs) or url.',
        );
      }

      if (await wouldCloseEveryWindow([activeTab.id])) {
        return createErrorResponse(LAST_WINDOW_MESSAGE);
      }

      await closeAgentTabs(activeTab.id);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              message: "Closed the agent's tab",
              closedCount: 1,
              closedTabIds: [activeTab.id],
            }),
          },
        ],
        isError: false,
      };
    } catch (error) {
      console.error('Error in CloseTabsTool.execute:', error);
      return createErrorResponse(
        `Error closing tabs: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export const closeTabsTool = new CloseTabsTool();

interface SwitchTabToolParams {
  tabId: number;
  windowId?: number;
}

/**
 * Tool for switching the active tab
 */
class SwitchTabTool extends BaseBrowserToolExecutor {
  readonly name = TOOL_NAMES.BROWSER.SWITCH_TAB;

  async execute(args: SwitchTabToolParams): Promise<ToolResult> {
    const { tabId, windowId } = args;

    console.log(`Attempting to switch to tab ID: ${tabId} in window ID: ${windowId}`);

    try {
      // Activating a tab hides the window's previous active tab. A session may do that in its
      // own window or the user's, never in a window another session works in.
      const sid = sessionOf(args);
      if (sid) {
        const target = await chrome.tabs.get(tabId);
        const owner = await windowOwner(target.windowId);
        if (owner && owner !== sid) {
          return createErrorResponse(
            `Tab ${tabId} is in another session's window; switching to it would hide that session's tab. ` +
              'Read or act on it by passing tabId to the tool instead.',
          );
        }
      }
      const focusAsked = windowId !== undefined;
      if (focusAsked) {
        await chrome.windows.update(windowId, { focused: true });
      }
      await chrome.tabs.update(tabId, { active: true });

      let updatedTab = await chrome.tabs.get(tabId);
      let win = await chrome.windows.get(updatedTab.windowId);
      // The window manager may take a moment to hand the focus over, or refuse (a desktop can stop an
      // app that does not hold the focus from taking it): report what Chrome says, not what was asked.
      for (let i = 0; focusAsked && !win.focused && i < 6; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        win = await chrome.windows.get(updatedTab.windowId);
      }
      updatedTab = await chrome.tabs.get(tabId);
      const tabActive = !!updatedTab.active;
      const windowFocused = !!win.focused;
      let message: string;
      if (!tabActive) {
        message = `Asked Chrome to activate tab ${tabId}, but it is not the active tab of its window.`;
      } else if (!focusAsked) {
        message = `Tab ${tabId} is the active tab of its window. Window focus was not changed (no windowId given).`;
      } else if (windowFocused) {
        message = `Switched to tab ${tabId}; its window has focus.`;
      } else {
        message = `Tab ${tabId} is the active tab of its window, but the window did not get focus (the window manager refused or Chrome is not the focused app): keyboard input still goes to another window.`;
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              message,
              tabId: updatedTab.id,
              windowId: updatedTab.windowId,
              url: updatedTab.url,
              tabActive,
              windowFocused,
            }),
          },
        ],
        isError: false,
      };
    } catch (error) {
      if (chrome.runtime.lastError) {
        console.error(`Chrome API Error: ${chrome.runtime.lastError.message}`, error);
        return createErrorResponse(`Chrome API Error: ${chrome.runtime.lastError.message}`);
      } else {
        console.error('Error in SwitchTabTool.execute:', error);
        return createErrorResponse(
          `Error switching tab: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}

export const switchTabTool = new SwitchTabTool();
