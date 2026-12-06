import { ToolExecutor } from '@/common/tool-handler';
import type { ToolResult } from '@/common/tool-handler';
import { ERROR_MESSAGES } from '@/common/constants';
import {
  coerceOptionalId,
  restrictedTabMessage,
  restrictedUrlReason,
  tabNotFoundMessage,
  TimeoutError,
  isTimeoutError,
  withTimeout,
} from './tool-guards';
import { NO_SESSION_TAB_MESSAGE, resolveDefaultTab, sessionOf } from './agent-workspace';

const PING_TIMEOUT_MS = 300;
/** Ceiling for one executeScript({files}) call (all frames). */
const INJECT_TIMEOUT_MS = 8000;
/** Ceiling for the main-frame-only retry after an all-frames injection timed out. */
const INJECT_RETRY_TIMEOUT_MS = 5000;
/** Default ceiling for a content-script round trip (raised for messages that carry a `timeout`). */
const MESSAGE_TIMEOUT_MS = 15000;
const MESSAGE_TIMEOUT_SLACK_MS = 5000;

/**
 * Ping action answered by each inject script. Readiness is checked per *script*: a tool
 * often injects several helpers (e.g. read_page uses accessibility-tree-helper.js and
 * interactive-elements-helper.js), and a per-tool ping let one helper answer for another,
 * so the second one was never injected.
 */
const SCRIPT_PING_ACTIONS: Record<string, string> = {
  'inject-scripts/accessibility-tree-helper.js': 'chrome_read_page_ping',
  'inject-scripts/interactive-elements-helper.js': 'chrome_get_interactive_elements_ping',
  'inject-scripts/click-helper.js': 'chrome_click_element_ping',
  'inject-scripts/fill-helper.js': 'chrome_fill_or_select_ping',
  'inject-scripts/network-helper.js': 'chrome_network_request_ping',
  'inject-scripts/keyboard-helper.js': 'chrome_keyboard_ping',
  'inject-scripts/screenshot-helper.js': 'chrome_screenshot_ping',
  'inject-scripts/web-fetcher-helper.js': 'chrome_web_fetcher_ping',
  'inject-scripts/element-picker.js': 'chrome_request_element_selection_ping',
  'inject-scripts/wait-helper.js': 'wait_helper_ping',
};

function unresponsiveMessage(tabId: number, what: string, ms: number): string {
  return (
    `Tab ${tabId} is unresponsive: ${what} did not complete within ${Math.round(ms / 1000)}s. ` +
    'The page may be hung or still loading — reload it (chrome_navigate with refresh=true) and retry.'
  );
}

/**
 * Base class for browser tool executors
 */
export abstract class BaseBrowserToolExecutor implements ToolExecutor {
  abstract name: string;
  abstract execute(args: any): Promise<ToolResult>;

  /**
   * Throw a clear error when the tab shows a page Chrome will not let extensions script
   * (chrome://, chrome-extension://, devtools://, view-source:, the Web Store...).
   */
  protected assertScriptable(tab: chrome.tabs.Tab): void {
    const url = tab.pendingUrl || tab.url;
    const reason = restrictedUrlReason(url);
    if (reason) throw new Error(restrictedTabMessage(tab.id ?? -1, url || '', reason));
  }

  /**
   * Inject content script(s) into a tab. Skips scripts whose own ping already answers,
   * bounds the injection with a timeout and retries main-frame-only once.
   */
  protected async injectContentScript(
    tabId: number,
    files: string[],
    injectImmediately = false,
    world: 'MAIN' | 'ISOLATED' = 'ISOLATED',
    allFrames: boolean = false,
    frameIds?: number[],
  ): Promise<void> {
    // Fail fast (and clearly) on closed tabs and restricted pages before pinging/injecting.
    this.assertScriptable(await this.getTabOrThrow(tabId));

    const pingFrameId = frameIds?.[0] ?? 0;
    const ping = async (action: string): Promise<boolean> => {
      try {
        const response: any = await withTimeout(
          chrome.tabs.sendMessage(tabId, { action }, { frameId: pingFrameId }),
          PING_TIMEOUT_MS,
          () => new TimeoutError(`${action} to tab ${tabId} timed out`),
        );
        return !!response && response.status === 'pong';
      } catch {
        return false; // no receiver yet: the normal pre-injection state
      }
    };

    let pending = files;
    if (files.every((f) => !!SCRIPT_PING_ACTIONS[f])) {
      const alive = await Promise.all(files.map((f) => ping(SCRIPT_PING_ACTIONS[f])));
      pending = files.filter((_, i) => !alive[i]);
    } else if (await ping(`${this.name}_ping`)) {
      pending = [];
    }
    if (pending.length === 0) return;

    const run = (target: { tabId: number; allFrames?: boolean; frameIds?: number[] }, ms: number) =>
      withTimeout(
        chrome.scripting.executeScript({ target, files: pending, injectImmediately, world } as any),
        ms,
        () => new TimeoutError(unresponsiveMessage(tabId, `injecting ${pending.join(', ')}`, ms)),
      );

    const target: { tabId: number; allFrames?: boolean; frameIds?: number[] } = { tabId };
    if (frameIds && frameIds.length > 0) target.frameIds = frameIds;
    else if (allFrames) target.allFrames = true;

    try {
      await run(target, INJECT_TIMEOUT_MS);
    } catch (injectionError) {
      // A slow/hung subframe (ads, heavy cross-origin iframes) can stall an all-frames
      // injection; the main frame is usually fine, so retry it alone once.
      const targetsMainFrame = !target.frameIds || target.frameIds.includes(0);
      if (isTimeoutError(injectionError) && targetsMainFrame) {
        try {
          await run({ tabId, frameIds: [0] }, INJECT_RETRY_TIMEOUT_MS);
          return;
        } catch (retryError) {
          throw new Error(
            isTimeoutError(retryError)
              ? unresponsiveMessage(
                  tabId,
                  `injecting ${pending.join(', ')}`,
                  INJECT_TIMEOUT_MS + INJECT_RETRY_TIMEOUT_MS,
                )
              : `${ERROR_MESSAGES.TOOL_EXECUTION_FAILED}: Failed to inject content script in tab ${tabId}: ${String((retryError as any)?.message ?? retryError)}`,
          );
        }
      }
      const errorMessage =
        injectionError instanceof Error ? injectionError.message : String(injectionError);
      if (isTimeoutError(injectionError)) throw new Error(errorMessage);
      throw new Error(
        `${ERROR_MESSAGES.TOOL_EXECUTION_FAILED}: Failed to inject content script in tab ${tabId}: ${errorMessage}`,
      );
    }
  }

  /**
   * Send a message to a tab's content script, bounded by a timeout. Messages carrying a
   * numeric `timeout` (click/wait helpers) automatically get that much more time.
   * No retry here: content-script actions (click, fill, keys) are not idempotent.
   */
  protected async sendMessageToTab(
    tabId: number,
    message: any,
    frameId?: number,
    timeoutMs?: number,
  ): Promise<any> {
    const ownTimeout =
      typeof message?.timeout === 'number' && Number.isFinite(message.timeout)
        ? message.timeout + MESSAGE_TIMEOUT_SLACK_MS
        : 0;
    const limit = timeoutMs ?? Math.max(MESSAGE_TIMEOUT_MS, ownTimeout);
    const action = message?.action || 'unknown';
    try {
      const send =
        typeof frameId === 'number'
          ? chrome.tabs.sendMessage(tabId, message, { frameId })
          : chrome.tabs.sendMessage(tabId, message);
      const response = await withTimeout(
        send,
        limit,
        () => new TimeoutError(unresponsiveMessage(tabId, `content script "${action}"`, limit)),
      );

      if (response && response.error) {
        throw new Error(String(response.error));
      }

      return response;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.error(`Error sending message to tab ${tabId} for action ${action}: ${errorMessage}`);
      if (/No tab with id/i.test(errorMessage)) throw new Error(tabNotFoundMessage(tabId));
      if (error instanceof Error) throw error;
      throw new Error(errorMessage);
    }
  }

  /** chrome.tabs.get with a clear "tab not found" error. */
  protected async getTabOrThrow(tabId: number): Promise<chrome.tabs.Tab> {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab && typeof tab.id === 'number') return tab;
    } catch {
      // fall through
    }
    throw new Error(tabNotFoundMessage(tabId));
  }

  /**
   * Resolve the tab a tool should act on:
   *  1. explicit tabId (number or numeric string) — must exist; NEVER silently falls back,
   *     because input would then land in a tab the caller did not mean;
   *  2. explicit windowId — the active tab of that window;
   *  3. the agent's own current tab (MCP group / last tab it worked in), see agent-workspace;
   *  4. the active tab of the current window (which then becomes the agent's tab).
   * A call that carries an MCP session id only ever gets step 1 or 2 or the session's own tab.
   */
  protected async resolveTab(
    args: { tabId?: unknown; windowId?: unknown } | undefined,
  ): Promise<chrome.tabs.Tab> {
    const tabId = coerceOptionalId(args?.tabId, 'tabId');
    if (tabId !== undefined) return this.getTabOrThrow(tabId);
    const windowId = coerceOptionalId(args?.windowId, 'windowId');
    if (windowId !== undefined) return this.getActiveTabOrThrowInWindow(windowId);
    const sessionId = sessionOf(args);
    const tab = await resolveDefaultTab(sessionId);
    if (!tab || typeof tab.id !== 'number')
      throw new Error(
        sessionId ? NO_SESSION_TAB_MESSAGE : 'No tab available: open one with chrome_navigate',
      );
    return tab;
  }

  /**
   * Get an existing tab by id. Returns null when no id was given; THROWS when an id was
   * given but the tab does not exist (callers used to fall back to the active tab).
   */
  protected async tryGetTab(tabId?: unknown): Promise<chrome.tabs.Tab | null> {
    const id = coerceOptionalId(tabId, 'tabId');
    if (id === undefined) return null;
    return this.getTabOrThrow(id);
  }

  /**
   * Get the active tab in the current window. Throws when not found.
   */
  protected async getActiveTabOrThrow(): Promise<chrome.tabs.Tab> {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!active || !active.id) throw new Error('Active tab not found');
    return active;
  }

  /**
   * Optionally focus window and/or activate tab. Defaults preserve current behavior
   * when caller sets activate/focus flags explicitly.
   */
  protected async ensureFocus(
    tab: chrome.tabs.Tab,
    options: { activate?: boolean; focusWindow?: boolean } = {},
  ): Promise<void> {
    const activate = options.activate === true;
    const focusWindow = options.focusWindow === true;
    if (focusWindow && typeof tab.windowId === 'number') {
      await chrome.windows.update(tab.windowId, { focused: true });
    }
    if (activate && typeof tab.id === 'number') {
      await chrome.tabs.update(tab.id, { active: true });
    }
  }

  /**
   * Resolve the effective background flag.
   * Default is true (do NOT steal focus). Caller must explicitly pass background=false to focus.
   */
  protected resolveBackground(arg: boolean | undefined): boolean {
    return arg !== false;
  }

  /**
   * Get the active tab. When windowId provided, search within that window; otherwise currentWindow.
   */
  protected async getActiveTabInWindow(windowId?: number): Promise<chrome.tabs.Tab | null> {
    if (typeof windowId === 'number') {
      const tabs = await chrome.tabs.query({ active: true, windowId });
      return tabs && tabs[0] ? tabs[0] : null;
    }
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs && tabs[0] ? tabs[0] : null;
  }

  /**
   * Same as getActiveTabInWindow, but throws if not found.
   */
  protected async getActiveTabOrThrowInWindow(windowId?: number): Promise<chrome.tabs.Tab> {
    const tab = await this.getActiveTabInWindow(windowId);
    if (!tab || !tab.id) {
      throw new Error(
        typeof windowId === 'number'
          ? `No active tab in window ${windowId} (window may have been closed); call get_windows_and_tabs`
          : 'Active tab not found',
      );
    }
    return tab;
  }
}
