/**
 * Pure helpers shared by the browser tools (no chrome.* or path-alias imports, so they
 * can be unit-checked under plain node).
 */

/** Coerce an id that may arrive as a numeric string ("123") from an MCP client. */
export function coerceOptionalId(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\s*\d+\s*$/.test(value)) return Number(value.trim());
  throw new Error(`Invalid ${label}: ${JSON.stringify(value)} (expected a non-negative integer)`);
}

/**
 * Normalise the tab/window addressing args of a tool call in place-safe fashion:
 * numeric strings become numbers, garbage throws (never silently ignored, because an
 * ignored tabId means the action lands in whatever tab happens to be focused).
 */
export function normalizeTargetArgs<T>(args: T): T {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const a = args as Record<string, unknown>;
  let out: Record<string, unknown> | null = null;
  const set = (k: string, v: unknown) => {
    if (!out) out = { ...a };
    out[k] = v;
  };
  for (const key of ['tabId', 'windowId', 'frameId']) {
    if (!(key in a)) continue;
    const coerced = coerceOptionalId(a[key], key);
    if (coerced !== a[key]) set(key, coerced);
  }
  if (Array.isArray(a.tabIds) && a.tabIds.some((v) => typeof v === 'string')) {
    set(
      'tabIds',
      a.tabIds.map((v) => coerceOptionalId(v, 'tabIds[]')),
    );
  }
  return (out ?? a) as T;
}

export function tabNotFoundMessage(tabId: number): string {
  return `tab ${tabId} not found — it may have been closed; call get_windows_and_tabs to list open tabs`;
}

const RESTRICTED_PREFIXES = [
  'chrome://',
  'chrome-extension://',
  'chrome-untrusted://',
  'chrome-search://',
  'devtools://',
  'view-source:',
  'edge://',
  'extension://',
];

/**
 * Chrome refuses content scripts / scripting on these URLs. Returns a human readable
 * reason, or null when the URL is scriptable (as far as we can tell up front).
 */
export function restrictedUrlReason(url: string | undefined | null): string | null {
  if (!url) return null;
  const lower = url.toLowerCase();
  const prefix = RESTRICTED_PREFIXES.find((p) => lower.startsWith(p));
  if (prefix) return `Chrome does not allow extensions to access ${prefix} pages`;
  if (
    /^https?:\/\/chromewebstore\.google\.com(\/|$)/.test(lower) ||
    /^https?:\/\/chrome\.google\.com\/webstore(\/|$)/.test(lower) ||
    /^https?:\/\/microsoftedge\.microsoft\.com\/addons(\/|$)/.test(lower)
  ) {
    return 'Chrome does not allow extensions to access the extension Web Store';
  }
  return null;
}

export function restrictedTabMessage(tabId: number, url: string, reason: string): string {
  return (
    `Cannot operate on tab ${tabId} (${url}): ${reason}. ` +
    'Navigate the tab to a normal http(s) page first, or target a different tab.'
  );
}

/**
 * Race a promise against a timer and ALWAYS clear the timer (no leaked timeouts keeping
 * the service worker busy). The losing promise is left to settle on its own.
 */
export function withTimeout<T>(work: Promise<T>, ms: number, makeError: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(makeError()), ms);
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TimeoutError';
  }
}

export function isTimeoutError(e: unknown): e is TimeoutError {
  return e instanceof Error && e.name === 'TimeoutError';
}

/**
 * Build chrome.tabs.query match patterns for "is this URL already open?".
 * Adds www/no-www and http/https variants for normal hostnames, but never invents a
 * `www.` variant for IP literals, localhost or other single-label hosts (that produced
 * bogus patterns like `http://www.127.0.0.1/*`). file:// URLs match exactly.
 */
export function buildUrlPatterns(input: string): string[] {
  const patterns = new Set<string>();
  if (input.includes('*')) return [input];
  let u: URL;
  try {
    u = new URL(input);
  } catch {
    patterns.add(input.endsWith('/') ? `${input}*` : `${input}/*`);
    return Array.from(patterns);
  }
  if (u.protocol === 'file:') return [`file://${u.pathname}`];
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return [`${u.protocol}//${u.host}/*`];
  }
  const bare = u.hostname.replace(/^\[|\]$/g, '');
  const isIpOrSingleLabel =
    /^\d{1,3}(\.\d{1,3}){3}$/.test(bare) || bare.includes(':') || !bare.includes('.');
  const port = u.port ? `:${u.port}` : '';
  const hosts = new Set<string>([u.host]);
  if (!isIpOrSingleLabel) {
    const noWww = u.hostname.replace(/^www\./, '');
    hosts.add(`${noWww}${port}`);
    hosts.add(`www.${noWww}${port}`);
  }
  const protocols = [u.protocol, u.protocol === 'https:' ? 'http:' : 'https:'];
  for (const p of protocols) for (const h of hosts) patterns.add(`${p}//${h}/*`);
  return Array.from(patterns);
}

/** Per-call deadline budget (ms) for handleCallTool; null = no deadline (tool has its own). */
export const DEFAULT_TOOL_BUDGET_MS = 45_000;
const MAX_TOOL_BUDGET_MS = 115_000; // the native server gives up at 120s anyway
const NO_DEADLINE_TOOLS = new Set([
  'chrome_gif_recorder', // stop/export renders frames, can take long
  'performance_start_trace', // may reload + wait
  'performance_stop_trace',
  'performance_analyze_insight',
  'chrome_network_capture', // start/stop with its own maxCaptureTime/inactivity timers
  'chrome_network_debugger_start',
  'chrome_network_debugger_stop',
  'chrome_network_capture_start',
  'chrome_network_capture_stop',
  'chrome_handle_download', // own timeoutMs (up to 300s)
  'chrome_request_element_selection', // waits for the human, own timeoutMs
]);

export function toolBudgetMs(name: string, args: any): number | null {
  if (NO_DEADLINE_TOOLS.has(name)) return null;
  const clamp = (ms: number) => Math.min(MAX_TOOL_BUDGET_MS, Math.max(DEFAULT_TOOL_BUDGET_MS, ms));
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  if (name === 'chrome_computer' && args?.action === 'wait') {
    const waitMs = Math.max(num(args?.duration) * 1000, num(args?.timeout) || 10_000);
    return clamp(waitMs + 15_000);
  }
  if (name === 'chrome_javascript') return clamp(num(args?.timeoutMs) + 15_000);
  if (name === 'chrome_network_request') return clamp(num(args?.timeout) + 15_000);
  if (name === 'chrome_navigate' || name === 'chrome_get_web_content') return 60_000;
  return DEFAULT_TOOL_BUDGET_MS;
}

/**
 * Give a scheme to bare hosts ("example.com/x" -> https://, "localhost:3000" / IPs -> http://).
 * Without it chrome.tabs.create resolves the string relative to the extension origin.
 */
export function normalizeNavigateUrl(url: string): string {
  const trimmed = url.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^(localhost|[\d.]+):\d+/i.test(trimmed)) {
    return trimmed;
  }
  if (trimmed === 'back' || trimmed === 'forward' || trimmed.includes('*')) return trimmed;
  const host = trimmed.split(/[/?#]/)[0];
  if (/^(localhost|\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:]+\])(:\d+)?$/i.test(host))
    return `http://${trimmed}`;
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?$/i.test(host)) return `https://${trimmed}`;
  return trimmed;
}
