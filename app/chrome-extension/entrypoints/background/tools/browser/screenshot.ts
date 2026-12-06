import { createErrorResponse, ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from '@/common/tools';
import { TOOL_MESSAGE_TYPES } from '@/common/message-types';
import {
  canvasToDataURL,
  createImageBitmapFromUrl,
  cropAndResizeImage,
  stitchImages,
} from '../../../../utils/image-utils';
import { screenshotContextManager } from '@/utils/screenshot-context';
import { cdpSessionManager } from '@/utils/cdp-session-manager';
import {
  restrictedUrlReason,
  restrictedTabMessage,
  withTimeout,
  TimeoutError,
} from '../tool-guards';

/**
 * Limits for images handed to the model. Larger images are rejected by the model API
 * (>8000 px on a side, >5 MB) — which poisons the whole client session — or silently
 * downscaled (shifting click coordinates). Viewport shots are fitted into the 1280 box AND
 * ~1.15 MP so the model sees them 1:1.
 */
const IMAGE_LIMITS = {
  VIEWPORT_MAX_SIDE: 1280,
  VIEWPORT_MAX_PIXELS: 1_150_000,
  READING_MAX_WIDTH: 1280,
  MAX_SIDE: 8000,
  MAX_BASE64_BYTES: 4_000_000,
};
const CDP_CAPTURE_TIMEOUT_MS = 10_000;

/** Scale factor (<=1) that fits w x h into the given box / area limits. */
export function fitScale(
  w: number,
  h: number,
  limits: { maxWidth?: number; maxHeight?: number; maxPixels?: number },
): number {
  let s = 1;
  if (limits.maxWidth && w * s > limits.maxWidth) s = limits.maxWidth / w;
  if (limits.maxHeight && h * s > limits.maxHeight) s = limits.maxHeight / h;
  if (limits.maxPixels && w * h * s * s > limits.maxPixels)
    s = Math.sqrt(limits.maxPixels / (w * h));
  return s;
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/**
 * Encode a capture for the model: fit the size limits, then step quality/scale down until
 * the base64 payload is under MAX_BASE64_BYTES. Reports the REAL encoded mime type (the
 * WebP encoder can fall back to PNG).
 */
async function encodeForModel(
  dataUrl: string,
  viewport: boolean,
): Promise<{ dataUrl: string; mimeType: string; width: number; height: number; reduced: boolean }> {
  const bitmap = await createImageBitmapFromUrl(dataUrl);
  let scale = viewport
    ? fitScale(bitmap.width, bitmap.height, {
        maxWidth: IMAGE_LIMITS.VIEWPORT_MAX_SIDE,
        maxHeight: IMAGE_LIMITS.VIEWPORT_MAX_SIDE,
        maxPixels: IMAGE_LIMITS.VIEWPORT_MAX_PIXELS,
      })
    : fitScale(bitmap.width, bitmap.height, {
        maxWidth: IMAGE_LIMITS.READING_MAX_WIDTH,
        maxHeight: IMAGE_LIMITS.MAX_SIDE,
      });
  let reduced = false;
  const qualities = [0.8, 0.6, 0.45];
  for (let attempt = 0; attempt < 8; attempt++) {
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Failed to get 2D context from OffscreenCanvas');
    ctx.drawImage(bitmap, 0, 0, width, height);
    for (const quality of qualities) {
      const blob = await canvas.convertToBlob({ type: 'image/webp', quality });
      const base64Bytes = Math.ceil(blob.size / 3) * 4;
      if (base64Bytes <= IMAGE_LIMITS.MAX_BASE64_BYTES) {
        bitmap.close?.();
        return {
          dataUrl: await blobToDataUrl(blob),
          mimeType: blob.type || 'image/png',
          width,
          height,
          reduced: reduced || quality !== qualities[0],
        };
      }
      if (blob.type !== 'image/webp') break; // lossless fallback: quality has no effect
    }
    scale *= 0.75;
    reduced = true;
  }
  bitmap.close?.();
  throw new Error('Screenshot is too large to return even after downscaling');
}

// Screenshot-specific constants
const SCREENSHOT_CONSTANTS = {
  SCROLL_DELAY_MS: 350, // Time to wait after scroll for rendering and lazy loading
  CAPTURE_STITCH_DELAY_MS: 50, // Small delay between captures in a scroll sequence
  MAX_CAPTURE_PARTS: 50, // Maximum number of parts to capture (for infinite scroll pages)
  MAX_CAPTURE_HEIGHT_PX: 50000, // Maximum height in pixels to capture
  PIXEL_TOLERANCE: 1,
  SCRIPT_INIT_DELAY: 100, // Delay for script initialization
} as {
  readonly SCROLL_DELAY_MS: number;
  CAPTURE_STITCH_DELAY_MS: number; // This one is mutable
  readonly MAX_CAPTURE_PARTS: number;
  readonly MAX_CAPTURE_HEIGHT_PX: number;
  readonly PIXEL_TOLERANCE: number;
  readonly SCRIPT_INIT_DELAY: number;
};

// Chrome allows only MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND (2) captureVisibleTab calls per second for
// the whole browser, so several sessions shooting at once would fail with a quota error. All
// captures go through one queue that spaces them out (and retries once on the quota error).
const CAPTURE_RATE_PER_SEC: number =
  (chrome.tabs as any)?.MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND > 0
    ? (chrome.tabs as any).MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND
    : 2;
// Sliding window: at most CAPTURE_RATE_PER_SEC calls in any CAPTURE_WINDOW_MS (a little over 1 s for safety),
// so a burst from several sessions goes out at once instead of being spaced one by one.
const CAPTURE_WINDOW_MS = 1080;
let captureQueue: Promise<unknown> = Promise.resolve();
let lastCaptureAt = 0;
const recentCaptureStarts: number[] = [];

function captureWaitMs(now: number): number {
  while (recentCaptureStarts.length && now - recentCaptureStarts[0] >= CAPTURE_WINDOW_MS) {
    recentCaptureStarts.shift();
  }
  if (recentCaptureStarts.length < CAPTURE_RATE_PER_SEC) return 0;
  return (
    recentCaptureStarts[recentCaptureStarts.length - CAPTURE_RATE_PER_SEC] + CAPTURE_WINDOW_MS - now
  );
}
// A window that gets no frames (fully covered, minimized, throttled by the compositor) never answers
// captureVisibleTab; waiting long for it stalls every session behind the shared queue. Give it a short
// deadline and remember the window as "slow" so the next shots go straight to CDP for a while.
const CAPTURE_TIMEOUT_MS = 2500;
const SLOW_WINDOW_TTL_MS = 60_000;
const slowWindows = new Map<number, number>();

interface CaptureInfo {
  path?: 'captureVisibleTab' | 'cdp' | 'cdp-slow-window';
  queueMs?: number;
  captureMs?: number;
  fallbackReason?: string;
}

function captureVisibleTabPaced(windowId: number, info?: CaptureInfo): Promise<string> {
  const enqueuedAt = Date.now();
  const run = captureQueue
    .catch(() => undefined)
    .then(async () => {
      for (let attempt = 0; ; attempt++) {
        const wait = captureWaitMs(Date.now());
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        lastCaptureAt = Date.now();
        recentCaptureStarts.push(lastCaptureAt);
        if (info) info.queueMs = lastCaptureAt - enqueuedAt;
        try {
          // A capture that never returns (window not rendering) must not block the queue.
          return await new Promise<string>((resolve, reject) => {
            const timer = setTimeout(
              () => reject(new Error(`captureVisibleTab timed out after ${CAPTURE_TIMEOUT_MS}ms`)),
              CAPTURE_TIMEOUT_MS,
            );
            chrome.tabs.captureVisibleTab(windowId, { format: 'png' }).then(
              (v) => (
                clearTimeout(timer),
                info && (info.captureMs = Date.now() - lastCaptureAt),
                resolve(v)
              ),
              (e) => (clearTimeout(timer), reject(e)),
            );
          });
        } catch (e) {
          if (attempt < 2 && /MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/.test(String(e))) continue;
          throw e;
        }
      }
    });
  captureQueue = run;
  return run;
}

// Adjust CAPTURE_STITCH_DELAY_MS to respect Chrome's capture rate if available in runtime
// Some TS typings don't expose MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND; use a safe cast with a sane fallback.
const __MAX_CAP_RATE: number | undefined = (chrome.tabs as any)
  ?.MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND;
if (typeof __MAX_CAP_RATE === 'number' && __MAX_CAP_RATE > 0) {
  // Minimum interval between consecutive captureVisibleTab calls (ms)
  const minIntervalMs = Math.ceil(1000 / __MAX_CAP_RATE);
  // Our capture loop already waits SCROLL_DELAY_MS between scroll and capture; add any extra delay needed
  const requiredExtraDelay = Math.max(0, minIntervalMs - SCREENSHOT_CONSTANTS.SCROLL_DELAY_MS);
  SCREENSHOT_CONSTANTS.CAPTURE_STITCH_DELAY_MS = Math.max(
    requiredExtraDelay,
    SCREENSHOT_CONSTANTS.CAPTURE_STITCH_DELAY_MS,
  );
}

interface ScreenshotToolParams {
  name: string;
  selector?: string;
  tabId?: number;
  background?: boolean;
  windowId?: number;
  width?: number;
  height?: number;
  storeBase64?: boolean;
  fullPage?: boolean;
  savePng?: boolean;
  maxHeight?: number; // Maximum height to capture in pixels (for infinite scroll pages)
}

/** Page details returned by screenshot-helper content script */
interface ScreenshotPageDetails {
  totalWidth: number;
  totalHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  devicePixelRatio: number;
  currentScrollX: number;
  currentScrollY: number;
}

const PAGE_DETAILS_REQUIRED_FIELDS: Array<keyof ScreenshotPageDetails> = [
  'totalWidth',
  'totalHeight',
  'viewportWidth',
  'viewportHeight',
  'devicePixelRatio',
  'currentScrollX',
  'currentScrollY',
];

/**
 * Validates and asserts that the response from content script contains valid page details
 */
function assertValidPageDetails(details: unknown): ScreenshotPageDetails {
  if (!details || typeof details !== 'object') {
    throw new Error(
      'Screenshot helper did not respond. The content script may not be injected or cannot run on this page.',
    );
  }

  const candidate = details as Partial<ScreenshotPageDetails>;
  const invalidFields = PAGE_DETAILS_REQUIRED_FIELDS.filter(
    (field) => typeof candidate[field] !== 'number' || !Number.isFinite(candidate[field]),
  );

  if (invalidFields.length > 0) {
    throw new Error(
      `Screenshot helper returned invalid page details (missing/invalid: ${invalidFields.join(', ')}).`,
    );
  }

  return candidate as ScreenshotPageDetails;
}

/**
 * Tool for capturing screenshots of web pages
 */
class ScreenshotTool extends BaseBrowserToolExecutor {
  readonly name = TOOL_NAMES.BROWSER.SCREENSHOT;

  /**
   * Execute screenshot operation
   */
  async execute(args: ScreenshotToolParams): Promise<ToolResult> {
    const {
      name = 'screenshot',
      selector,
      storeBase64 = true,
      fullPage = false,
      savePng = false,
    } = args;

    console.log(`Starting screenshot with options:`, args);

    // Resolve target tab (explicit or active)
    const tab = await this.resolveTab(args);

    // Check URL restrictions
    const restricted = restrictedUrlReason(tab.pendingUrl || tab.url);
    if (restricted) {
      return createErrorResponse(
        restrictedTabMessage(tab.id!, tab.pendingUrl || tab.url || '', restricted),
      );
    }

    // A tab that is not the active tab of its window cannot be captured with
    // captureVisibleTab (it would return the focused tab's pixels). Hold one CDP session for
    // the whole capture so multi-part (full page) shots don't toggle the debug infobar.
    let heldCdpSession = false;
    if (!tab.active) {
      try {
        await cdpSessionManager.attach(tab.id!, 'screenshot-bg');
        heldCdpSession = true;
      } catch (e) {
        return createErrorResponse(
          `Cannot capture tab ${tab.id}: it is not the active tab of its window and the debugger ` +
            `could not attach (${e instanceof Error ? e.message : String(e)}). ` +
            'Activate it with chrome_switch_tab and retry.',
        );
      }
    }

    const startedAt = Date.now();
    const captureInfo: CaptureInfo = {};
    let finalImageDataUrl: string | undefined;
    let finalImageWidthCss: number | undefined;
    let finalImageHeightCss: number | undefined;
    let originalScroll: { x: number; y: number } | null = null;
    let didPreparePage = false;
    let pageDetails: ScreenshotPageDetails | undefined;

    try {
      const background = args.background === true;
      // CDP path: background=true with simple viewport capture (no fullPage, no selector)
      const canUseCdpCapture = background && !fullPage && !selector;

      // === Path 1: CDP viewport capture (no content script needed) ===
      if (canUseCdpCapture) {
        try {
          const tabId = tab.id!;
          await withTimeout(
            cdpSessionManager.withSession(tabId, 'screenshot', async () => {
              const metrics: any = await cdpSessionManager.sendCommand(
                tabId,
                'Page.getLayoutMetrics',
                {},
              );
              const viewport = metrics?.layoutViewport ||
                metrics?.visualViewport || {
                  clientWidth: 800,
                  clientHeight: 600,
                  pageX: 0,
                  pageY: 0,
                };
              const shot: any = await cdpSessionManager.sendCommand(
                tabId,
                'Page.captureScreenshot',
                {
                  format: 'png',
                },
              );
              const base64Data = typeof shot?.data === 'string' ? shot.data : '';
              if (!base64Data) {
                throw new Error('CDP Page.captureScreenshot returned empty data');
              }
              finalImageDataUrl = `data:image/png;base64,${base64Data}`;
              finalImageWidthCss = Math.round(viewport.clientWidth || 800);
              finalImageHeightCss = Math.round(viewport.clientHeight || 600);
            }),
            CDP_CAPTURE_TIMEOUT_MS,
            () => new TimeoutError('CDP capture timed out'),
          );
        } catch (e) {
          console.warn('CDP viewport capture failed, falling back to helper path:', e);
        }
      }

      // === Path 2: Helper-assisted capture (requires content script) ===
      if (!finalImageDataUrl) {
        // Always inject helper when we need pageDetails
        await this.injectContentScript(tab.id!, ['inject-scripts/screenshot-helper.js']);
        await new Promise((resolve) => setTimeout(resolve, SCREENSHOT_CONSTANTS.SCRIPT_INIT_DELAY));

        // Prepare page (hide scrollbars, handle fixed elements)
        const prepareResp = await this.sendMessageToTab(tab.id!, {
          action: TOOL_MESSAGE_TYPES.SCREENSHOT_PREPARE_PAGE_FOR_CAPTURE,
          options: { fullPage },
        });
        if (!prepareResp || prepareResp.success !== true) {
          throw new Error(
            'Screenshot helper did not acknowledge page preparation. The content script may not be injected or cannot run on this page.',
          );
        }
        didPreparePage = true;

        // Get page details with validation
        const rawPageDetails = await this.sendMessageToTab(tab.id!, {
          action: TOOL_MESSAGE_TYPES.SCREENSHOT_GET_PAGE_DETAILS,
        });
        pageDetails = assertValidPageDetails(rawPageDetails);
        originalScroll = { x: pageDetails.currentScrollX, y: pageDetails.currentScrollY };

        if (fullPage) {
          this.logInfo('Capturing full page...');
          finalImageDataUrl = await this._captureFullPage(tab, args, pageDetails);
          // Compute final CSS size
          if (args.width && args.height) {
            finalImageWidthCss = args.width;
            finalImageHeightCss = args.height;
          } else if (args.width && !args.height) {
            finalImageWidthCss = args.width;
            const ratio = pageDetails.totalHeight / pageDetails.totalWidth;
            finalImageHeightCss = Math.round(args.width * ratio);
          } else if (!args.width && args.height) {
            finalImageHeightCss = args.height;
            const ratio = pageDetails.totalWidth / pageDetails.totalHeight;
            finalImageWidthCss = Math.round(args.height * ratio);
          } else {
            finalImageWidthCss = pageDetails.totalWidth;
            finalImageHeightCss = pageDetails.totalHeight;
          }
        } else if (selector) {
          this.logInfo(`Capturing element: ${selector}`);
          finalImageDataUrl = await this._captureElement(tab, args, pageDetails.devicePixelRatio);
          if (args.width && args.height) {
            finalImageWidthCss = args.width;
            finalImageHeightCss = args.height;
          } else {
            finalImageWidthCss = pageDetails.viewportWidth;
            finalImageHeightCss = pageDetails.viewportHeight;
          }
        } else {
          // Visible area only
          this.logInfo('Capturing visible area...');
          finalImageDataUrl = await this.captureViewport(
            tab,
            pageDetails.devicePixelRatio,
            captureInfo,
          );
          finalImageWidthCss = pageDetails.viewportWidth;
          finalImageHeightCss = pageDetails.viewportHeight;
        }
      }

      if (!finalImageDataUrl) {
        throw new Error('Failed to capture image data');
      }

      // 2. Output: return the picture itself (no download prompt, nothing to click).
      // Viewport captures are fitted inside 1280x1280 and ~1.15 MP so the model sees them 1:1 —
      // anything larger gets silently downsampled by the model, which breaks click coordinates.
      // Full-page/element captures cap width 1280, height 8000 and ~4 MB (API limits).
      const isViewportShot = !fullPage && !selector;
      const beforeEncode = Date.now();
      const image = await encodeForModel(finalImageDataUrl, isViewportShot);
      const encodeMs = Date.now() - beforeEncode;

      // Coordinates given in image space are scaled back to viewport CSS pixels by
      // chrome_computer, so record the REAL image size (not the viewport size).
      const viewportWidth = pageDetails?.viewportWidth ?? finalImageWidthCss;
      const viewportHeight = pageDetails?.viewportHeight ?? finalImageHeightCss;
      if (isViewportShot && viewportWidth && viewportHeight) {
        let hostname = '';
        try {
          hostname = tab.url ? new URL(tab.url).hostname : '';
        } catch {
          // ignore
        }
        screenshotContextManager.setContext(tab.id!, {
          screenshotWidth: image.width,
          screenshotHeight: image.height,
          viewportWidth,
          viewportHeight,
          devicePixelRatio: pageDetails?.devicePixelRatio,
          hostname,
        });
      } else {
        screenshotContextManager.clear(tab.id!);
      }

      const payload: Record<string, unknown> = {
        base64Data: image.dataUrl.replace(/^data:image\/[^;]+;base64,/, ''),
        mimeType: image.mimeType,
        image: `${image.width}x${image.height}`,
        viewport:
          viewportWidth && viewportHeight ? `${viewportWidth}x${viewportHeight}` : undefined,
        coordinates: isViewportShot
          ? 'use pixel coordinates of this image; they are mapped to the page automatically'
          : 'not a viewport capture: do not click by coordinates from this image',
      };
      // Where the time went, so a slow screenshot can be explained from the answer alone.
      payload.timing = { totalMs: Date.now() - startedAt, encodeMs, ...captureInfo };
      if (image.reduced) {
        payload.note =
          'image was downscaled/compressed to stay within model image limits; use maxHeight or selector for detail';
      }
      if (savePng === true) {
        // The native server writes the file itself (no chrome.downloads => no Save dialog).
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        payload.saveFile = {
          filename: `${name.replace(/[^a-z0-9_-]/gi, '_') || 'screenshot'}_${timestamp}.png`,
          base64: finalImageDataUrl.replace(/^data:image\/[^;]+;base64,/, ''),
        };
      }
      // storeBase64=false: no inline image (metadata only, plus the saved file when savePng).
      if (storeBase64 === false) delete payload.base64Data;
      return { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: false };
    } catch (error) {
      console.error('Error during screenshot execution:', error);
      return createErrorResponse(
        `Screenshot error: ${error instanceof Error ? error.message : JSON.stringify(error)}`,
      );
    } finally {
      // 3. Reset page only if we prepared it
      if (didPreparePage) {
        try {
          // Only include scroll position if we successfully captured it
          const resetMessage: Record<string, unknown> = {
            action: TOOL_MESSAGE_TYPES.SCREENSHOT_RESET_PAGE_AFTER_CAPTURE,
          };
          if (originalScroll) {
            resetMessage.scrollX = originalScroll.x;
            resetMessage.scrollY = originalScroll.y;
          }
          await this.sendMessageToTab(tab.id!, resetMessage);
        } catch (err) {
          console.warn('Failed to reset page, tab might have closed:', err);
        }
      }
      if (heldCdpSession) await cdpSessionManager.detach(tab.id!, 'screenshot-bg');
    }
  }

  /**
   * Log information
   */
  private logInfo(message: string) {
    console.log(`[Screenshot Tool] ${message}`);
  }

  /**
   * Capture the visible viewport of THIS tab, in physical pixels.
   * - Active tab of its window: chrome.tabs.captureVisibleTab(windowId) — no debugger, so no
   *   "being debugged" infobar on every shot.
   * - Any other tab: CDP Page.captureScreenshot (captureVisibleTab has no tabId and would
   *   return the focused tab's pixels). Clipped to the layout viewport and scaled by DPR so the
   *   result matches captureVisibleTab and the crop/stitch math stays valid.
   */
  private async captureViewport(
    tab: chrome.tabs.Tab,
    dpr?: number,
    info: CaptureInfo = {},
  ): Promise<string> {
    const tabId = tab.id!;
    const fresh = await this.getTabOrThrow(tabId);
    const slowUntil = slowWindows.get(fresh.windowId) ?? 0;
    if (fresh.active && slowUntil > Date.now()) {
      info.fallbackReason = 'window was slow recently';
    } else if (fresh.active) {
      try {
        const dataUrl = await captureVisibleTabPaced(fresh.windowId, info);
        if (dataUrl) {
          slowWindows.delete(fresh.windowId);
          info.path = 'captureVisibleTab';
          return dataUrl;
        }
      } catch (e) {
        // Window not rendering for captureVisibleTab: fall back to CDP below, skip it for a while.
        slowWindows.set(fresh.windowId, Date.now() + SLOW_WINDOW_TTL_MS);
        info.fallbackReason = String(e instanceof Error ? e.message : e).slice(0, 120);
        console.warn(`captureVisibleTab failed for tab ${tabId}, trying CDP:`, e);
      }
    }
    info.path = fresh.active && !info.fallbackReason ? 'captureVisibleTab' : 'cdp';
    const cdpStart = Date.now();
    const result = await withTimeout(
      cdpSessionManager.withSession(tabId, 'screenshot', async () => {
        const params: Record<string, unknown> = { format: 'png', fromSurface: true };
        if (typeof dpr === 'number' && dpr > 0) {
          const metrics: any = await cdpSessionManager.sendCommand(
            tabId,
            'Page.getLayoutMetrics',
            {},
          );
          const vp = metrics?.cssLayoutViewport || metrics?.layoutViewport;
          if (vp?.clientWidth && vp?.clientHeight) {
            params.clip = {
              x: vp.pageX ?? 0,
              y: vp.pageY ?? 0,
              width: vp.clientWidth,
              height: vp.clientHeight,
              scale: dpr,
            };
          }
        }
        const shot: any = await cdpSessionManager.sendCommand(
          tabId,
          'Page.captureScreenshot',
          params,
        );
        const data = typeof shot?.data === 'string' ? shot.data : '';
        if (!data) throw new Error('CDP Page.captureScreenshot returned empty data');
        return `data:image/png;base64,${data}`;
      }),
      CDP_CAPTURE_TIMEOUT_MS,
      () =>
        new TimeoutError(
          `Capturing background tab ${tabId} timed out after ${CDP_CAPTURE_TIMEOUT_MS / 1000}s ` +
            '(Chrome may not render hidden tabs). Activate it with chrome_switch_tab and retry.',
        ),
    );
    info.captureMs = Date.now() - cdpStart;
    return result;
  }

  /**
   * Capture specific element
   */
  async _captureElement(
    tab: chrome.tabs.Tab,
    options: ScreenshotToolParams,
    pageDpr: number,
  ): Promise<string> {
    const tabId = tab.id!;
    const elementDetails = await this.sendMessageToTab(tabId, {
      action: TOOL_MESSAGE_TYPES.SCREENSHOT_GET_ELEMENT_DETAILS,
      selector: options.selector,
    });

    const dpr = elementDetails.devicePixelRatio || pageDpr || 1;

    // Element rect is viewport-relative, in CSS pixels
    // captureVisibleTab captures in physical pixels
    const cropRectPx = {
      x: elementDetails.rect.x * dpr,
      y: elementDetails.rect.y * dpr,
      width: elementDetails.rect.width * dpr,
      height: elementDetails.rect.height * dpr,
    };

    // Small delay to ensure element is fully rendered after scrollIntoView
    await new Promise((resolve) => setTimeout(resolve, SCREENSHOT_CONSTANTS.SCRIPT_INIT_DELAY));

    const visibleCaptureDataUrl = await this.captureViewport(tab, dpr);
    if (!visibleCaptureDataUrl) {
      throw new Error('Failed to capture visible tab for element cropping');
    }

    const croppedCanvas = await cropAndResizeImage(
      visibleCaptureDataUrl,
      cropRectPx,
      dpr,
      options.width, // Target output width in CSS pixels
      options.height, // Target output height in CSS pixels
    );
    return canvasToDataURL(croppedCanvas);
  }

  /**
   * Capture full page
   */
  async _captureFullPage(
    tab: chrome.tabs.Tab,
    options: ScreenshotToolParams,
    initialPageDetails: any,
  ): Promise<string> {
    const tabId = tab.id!;
    const dpr = initialPageDetails.devicePixelRatio;
    const totalWidthCss = options.width || initialPageDetails.totalWidth; // Use option width if provided
    const totalHeightCss = initialPageDetails.totalHeight; // Full page always uses actual height

    // Apply maximum height limit for infinite scroll pages
    const maxHeightPx = options.maxHeight || SCREENSHOT_CONSTANTS.MAX_CAPTURE_HEIGHT_PX;
    const limitedHeightCss = Math.min(totalHeightCss, maxHeightPx / dpr);

    const totalWidthPx = totalWidthCss * dpr;
    const totalHeightPx = limitedHeightCss * dpr;

    // Viewport dimensions (CSS pixels) - logged for debugging
    this.logInfo(
      `Viewport size: ${initialPageDetails.viewportWidth}x${initialPageDetails.viewportHeight} CSS pixels`,
    );
    this.logInfo(
      `Page dimensions: ${totalWidthCss}x${totalHeightCss} CSS pixels (limited to ${limitedHeightCss} height)`,
    );

    const viewportHeightCss = initialPageDetails.viewportHeight;

    const capturedParts = [];
    let currentScrollYCss = 0;
    let capturedHeightPx = 0;
    let partIndex = 0;

    while (capturedHeightPx < totalHeightPx && partIndex < SCREENSHOT_CONSTANTS.MAX_CAPTURE_PARTS) {
      this.logInfo(
        `Capturing part ${partIndex + 1}... (${Math.round((capturedHeightPx / totalHeightPx) * 100)}%)`,
      );

      if (currentScrollYCss > 0) {
        // Don't scroll for the first part if already at top
        const scrollResp = await this.sendMessageToTab(tabId, {
          action: TOOL_MESSAGE_TYPES.SCREENSHOT_SCROLL_PAGE,
          x: 0,
          y: currentScrollYCss,
          scrollDelay: SCREENSHOT_CONSTANTS.SCROLL_DELAY_MS,
        });
        // Update currentScrollYCss based on actual scroll achieved
        currentScrollYCss = scrollResp.newScrollY;
      }

      // Ensure rendering after scroll
      await new Promise((resolve) =>
        setTimeout(resolve, SCREENSHOT_CONSTANTS.CAPTURE_STITCH_DELAY_MS),
      );

      const dataUrl = await this.captureViewport(tab, dpr);
      if (!dataUrl) throw new Error('captureVisibleTab returned empty during full page capture');

      const yOffsetPx = currentScrollYCss * dpr;
      capturedParts.push({ dataUrl, y: yOffsetPx });

      const imgForHeight = await createImageBitmapFromUrl(dataUrl); // To get actual captured height
      const lastPartEffectiveHeightPx = Math.min(imgForHeight.height, totalHeightPx - yOffsetPx);

      capturedHeightPx = yOffsetPx + lastPartEffectiveHeightPx;

      if (capturedHeightPx >= totalHeightPx - SCREENSHOT_CONSTANTS.PIXEL_TOLERANCE) break;

      currentScrollYCss += viewportHeightCss;
      // Prevent overscrolling past the document height for the next scroll command
      if (
        currentScrollYCss > totalHeightCss - viewportHeightCss &&
        currentScrollYCss < totalHeightCss
      ) {
        currentScrollYCss = totalHeightCss - viewportHeightCss;
      }
      partIndex++;
    }

    // Check if we hit any limits
    if (partIndex >= SCREENSHOT_CONSTANTS.MAX_CAPTURE_PARTS) {
      this.logInfo(
        `Reached maximum number of capture parts (${SCREENSHOT_CONSTANTS.MAX_CAPTURE_PARTS}). This may be an infinite scroll page.`,
      );
    }
    if (totalHeightCss > limitedHeightCss) {
      this.logInfo(
        `Page height (${totalHeightCss}px) exceeds maximum capture height (${maxHeightPx / dpr}px). Capturing limited portion.`,
      );
    }

    this.logInfo('Stitching image...');
    const finalCanvas = await stitchImages(capturedParts, totalWidthPx, totalHeightPx);

    // If user specified width but not height (or vice versa for full page), resize maintaining aspect ratio
    let outputCanvas = finalCanvas;
    if (options.width && !options.height) {
      const targetWidthPx = options.width * dpr;
      const aspectRatio = finalCanvas.height / finalCanvas.width;
      const targetHeightPx = targetWidthPx * aspectRatio;
      outputCanvas = new OffscreenCanvas(targetWidthPx, targetHeightPx);
      const ctx = outputCanvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(finalCanvas, 0, 0, targetWidthPx, targetHeightPx);
      }
    } else if (options.height && !options.width) {
      const targetHeightPx = options.height * dpr;
      const aspectRatio = finalCanvas.width / finalCanvas.height;
      const targetWidthPx = targetHeightPx * aspectRatio;
      outputCanvas = new OffscreenCanvas(targetWidthPx, targetHeightPx);
      const ctx = outputCanvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(finalCanvas, 0, 0, targetWidthPx, targetHeightPx);
      }
    } else if (options.width && options.height) {
      // Both specified, direct resize
      const targetWidthPx = options.width * dpr;
      const targetHeightPx = options.height * dpr;
      outputCanvas = new OffscreenCanvas(targetWidthPx, targetHeightPx);
      const ctx = outputCanvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(finalCanvas, 0, 0, targetWidthPx, targetHeightPx);
      }
    }

    return canvasToDataURL(outputCanvas);
  }
}

export const screenshotTool = new ScreenshotTool();
