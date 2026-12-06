import { createErrorResponse, ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from '@/common/tools';
import { cdpSessionManager } from '@/utils/cdp-session-manager';
import { fileOperation } from '../../file-ops';

interface FileUploadToolParams {
  selector: string; // CSS selector for the file input element
  filePath?: string; // Local file path
  fileUrl?: string; // URL to download file from
  base64Data?: string; // Base64 encoded file data
  fileName?: string; // Optional filename when using base64 or URL
  multiple?: boolean; // Whether to allow multiple files
  tabId?: number; // Target existing tab id
  windowId?: number; // When no tabId, pick active tab from this window
}

/** Largest file the in-page (DataTransfer) upload takes: its bytes travel through the extension. */
const MAX_INPAGE_BYTES = 50 * 1024 * 1024;
/** Raw bytes per host read / page injection. A native message is limited to 1 MB; base64 is 4/3 bigger. */
const CHUNK_BYTES = 384 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  avif: 'image/avif',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  html: 'text/html',
  json: 'application/json',
  zip: 'application/zip',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
};

type UploadMeta = { size: number; name?: string; mime?: string };

/** A problem with the request itself (bad selector, not a file input): the in-page upload cannot help. */
class UploadInputError extends Error {}

function baseName(p: string): string {
  return p.split(/[/\\]/).pop() || 'uploaded-file';
}

function mimeFor(name: string, dataUrlMime?: string): string {
  if (dataUrlMime) return dataUrlMime;
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

/** `data:<mime>;base64,<data>` -> { mime, data }; plain base64 passes through. */
function splitDataUrl(b64: string): { mime?: string; data: string } {
  const m = /^data:([^;,]*)(?:;[^,]*)?,/.exec(b64);
  return m ? { mime: m[1] || undefined, data: b64.slice(m[0].length) } : { data: b64 };
}

function base64Size(data: string): number {
  const clean = data.replace(/\s/g, '');
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.floor((clean.length * 3) / 4) - pad;
}

function tooBigMessage(bytes: number): string {
  return (
    `File is ${(bytes / 1048576).toFixed(1)} MB, over the ${MAX_INPAGE_BYTES / 1048576} MB limit of the ` +
    'in-page upload that is used when the extension has no access to file URLs. Turn on "Allow access to ' +
    'file URLs" for the extension (chrome://extensions) so the debugger upload can be used.'
  );
}

/**
 * Tool for uploading files to web forms. First choice: Chrome DevTools Protocol
 * (DOM.setFileInputFiles, like Playwright's setInputFiles), which needs the extension to be allowed
 * to read file URLs. When Chrome refuses that ("Not allowed"), the bytes are put into the input from
 * inside the page instead: File -> DataTransfer -> input.files -> input + change events.
 */
class FileUploadTool extends BaseBrowserToolExecutor {
  readonly name = TOOL_NAMES.BROWSER.FILE_UPLOAD;
  constructor() {
    super();
  }

  async execute(args: FileUploadToolParams): Promise<ToolResult> {
    const { selector, filePath, fileUrl, base64Data, fileName } = args;

    console.log(`Starting file upload operation with options:`, {
      ...args,
      base64Data: base64Data ? `<${base64Data.length} chars>` : undefined,
    });

    if (!selector) {
      return createErrorResponse('Selector is required for file upload');
    }
    if (!filePath && !fileUrl && !base64Data) {
      return createErrorResponse('One of filePath, fileUrl, or base64Data must be provided');
    }

    let hostFile: string | undefined; // a file the host made for us (URL download / base64): removed at the end
    // DOM.setFileInputFiles hands the page a reference to the file on disk, read when the page submits
    // or reads it: after a debugger upload the file must stay (the host removes old ones, see files.rs).
    let keepFile = false;
    try {
      const tab = await this.resolveTab(args);
      if (!tab.id) return createErrorResponse('No active tab found');
      const tabId = tab.id;

      // 1. A path on disk: given, or made by the host from a URL / base64 data.
      let path = filePath;
      let prepareError: string | undefined;
      if (!path) {
        const prep = await fileOperation({
          action: 'prepareFile',
          fileUrl,
          base64Data,
          fileName: fileName || 'uploaded-file',
        });
        if (prep.success && typeof prep.filePath === 'string') {
          path = hostFile = prep.filePath;
        } else {
          prepareError = prep.error || 'the native host could not prepare the file';
        }
      }

      // 2. Debugger upload.
      let method: 'cdp' | 'datatransfer' | undefined;
      let fallbackReason: string | undefined = prepareError;
      if (path) {
        try {
          await this.setFilesWithCdp(tabId, selector, path);
          method = 'cdp';
          keepFile = true;
        } catch (e) {
          if (e instanceof UploadInputError) throw e;
          fallbackReason = e instanceof Error ? e.message : String(e);
        }
      }

      // 3. Fallback: the bytes go into the input from inside the page.
      let label = path || fileName || 'uploaded-file';
      let size: number | undefined;
      if (!method) {
        const sent = await this.setFilesInPage(tabId, selector, {
          path,
          fileUrl,
          base64Data,
          fileName,
        });
        method = 'datatransfer';
        label = sent.name;
        size = sent.size;
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              message: 'File(s) uploaded successfully',
              files: [label],
              selector,
              fileCount: 1,
              method,
              ...(size !== undefined ? { size } : {}),
              ...(method === 'datatransfer' && fallbackReason ? { fallbackReason } : {}),
            }),
          },
        ],
        isError: false,
      };
    } catch (error) {
      console.error('Error in file upload operation:', error);
      return createErrorResponse(
        `Error uploading file: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      // Temp files of the host (a URL download, a base64 file, a spilled large upload) are not kept
      // once their bytes are in the page, or when the upload failed.
      const temp = hostFile || filePath;
      if (temp && !keepFile) {
        try {
          await fileOperation({ action: 'cleanupFile', filePath: temp }, 10000);
        } catch {
          // best effort: the host only removes files in its own upload folder anyway
        }
      }
    }
  }

  /** DOM.setFileInputFiles through the debugger. Needs "Allow access to file URLs"; Chrome says "Not allowed" without it. */
  private async setFilesWithCdp(tabId: number, selector: string, path: string): Promise<void> {
    await cdpSessionManager.withSession(tabId, 'file-upload', async () => {
      await cdpSessionManager.sendCommand(tabId, 'DOM.enable', {});
      await cdpSessionManager.sendCommand(tabId, 'Runtime.enable', {});

      const { root } = (await cdpSessionManager.sendCommand(tabId, 'DOM.getDocument', {
        depth: -1,
        pierce: true,
      })) as { root: { nodeId: number } };

      const { nodeId } = (await cdpSessionManager.sendCommand(tabId, 'DOM.querySelector', {
        nodeId: root.nodeId,
        selector: selector,
      })) as { nodeId: number };

      if (!nodeId || nodeId === 0) {
        throw new UploadInputError(`Element with selector "${selector}" not found`);
      }

      const { node } = (await cdpSessionManager.sendCommand(tabId, 'DOM.describeNode', {
        nodeId,
      })) as { node: { nodeName: string; attributes?: string[] } };

      if (node.nodeName !== 'INPUT') {
        throw new UploadInputError(`Element with selector "${selector}" is not an input element`);
      }

      const attributes = node.attributes || [];
      let isFileInput = false;
      for (let i = 0; i < attributes.length; i += 2) {
        if (attributes[i] === 'type' && attributes[i + 1] === 'file') {
          isFileInput = true;
          break;
        }
      }
      if (!isFileInput) {
        throw new UploadInputError(
          `Element with selector "${selector}" is not a file input (type="file")`,
        );
      }

      await cdpSessionManager.sendCommand(tabId, 'DOM.setFileInputFiles', {
        nodeId,
        files: [path],
      });

      // Trigger change event to ensure the page reacts to the file upload
      await cdpSessionManager.sendCommand(tabId, 'Runtime.evaluate', {
        expression: `
          (function() {
            const element = document.querySelector('${selector.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}');
            if (element) {
              const event = new Event('change', { bubbles: true });
              element.dispatchEvent(event);
              return true;
            }
            return false;
          })()
        `,
      });
    });
  }

  /** Read the file in chunks and rebuild it inside the page as File -> DataTransfer -> input.files. */
  private async setFilesInPage(
    tabId: number,
    selector: string,
    src: { path?: string; fileUrl?: string; base64Data?: string; fileName?: string },
  ): Promise<{ name: string; size: number }> {
    const chunks = this.chunksOf(src);
    let name = src.fileName || (src.path ? baseName(src.path) : 'uploaded-file');
    let mime: string | undefined;
    let total = 0;
    let begun = false;
    try {
      // the first item is this call's own meta (size, name, mime hint), the rest are base64 chunks
      for await (const item of chunks) {
        if (typeof item !== 'string') {
          const meta = item;
          if (meta.size > MAX_INPAGE_BYTES) throw new Error(tooBigMessage(meta.size));
          name = src.fileName || meta.name || name;
          mime = mimeFor(name, meta.mime);
          await this.inPage(tabId, 'begin', selector, { name, mime });
          begun = true;
          continue;
        }
        const b64 = item;
        total += base64Size(b64);
        if (total > MAX_INPAGE_BYTES) throw new Error(tooBigMessage(total));
        await this.inPage(tabId, 'chunk', selector, { b64 });
      }
      if (!begun) throw new Error('The file is empty or could not be read');
      const done = await this.inPage(tabId, 'commit', selector, {});
      return { name: done.name ?? name, size: done.size ?? total };
    } catch (e) {
      if (begun) await this.inPage(tabId, 'abort', selector, {}).catch(() => {});
      throw e;
    }
  }

  /** the source's meta (size, name, mime hint) first, then its base64 chunks. Nothing is kept on the instance: calls run in parallel. */
  private async *chunksOf(src: {
    path?: string;
    fileUrl?: string;
    base64Data?: string;
    fileName?: string;
  }): AsyncGenerator<UploadMeta | string> {
    if (src.base64Data) {
      const { mime, data } = splitDataUrl(src.base64Data);
      const clean = data.replace(/\s/g, '');
      yield { size: base64Size(clean), mime };
      const step = Math.ceil(CHUNK_BYTES / 3) * 4; // multiple of 4: chunks decode on their own
      for (let i = 0; i < clean.length; i += step) yield clean.slice(i, i + step);
      return;
    }
    if (src.path) {
      let offset = 0;
      let size = Infinity;
      for (;;) {
        const r = await fileOperation({
          action: 'readBase64File',
          filePath: src.path,
          offset,
          length: CHUNK_BYTES,
        });
        if (!r.success)
          throw new Error(r.error || 'Failed to read the file through the native host');
        if (offset === 0) {
          size = Number(r.size) || 0;
          yield { size, name: typeof r.fileName === 'string' ? r.fileName : undefined };
        }
        if (typeof r.base64Data === 'string' && r.base64Data) yield r.base64Data;
        offset += Number(r.length) || 0;
        if (r.eof || !r.length || offset >= size) return;
      }
    }
    if (src.fileUrl) {
      // the host could not download it: try from the browser
      const res = await fetch(src.fileUrl);
      if (!res.ok) throw new Error(`Failed to download ${src.fileUrl}: HTTP ${res.status}`);
      const buf = new Uint8Array(await res.arrayBuffer());
      const urlName = baseName(new URL(src.fileUrl).pathname);
      yield {
        size: buf.length,
        name: urlName,
        mime: res.headers.get('content-type')?.split(';')[0] || undefined,
      };
      for (let i = 0; i < buf.length; i += CHUNK_BYTES) {
        let bin = '';
        const part = buf.subarray(i, i + CHUNK_BYTES);
        for (let j = 0; j < part.length; j += 0x8000) {
          bin += String.fromCharCode(...part.subarray(j, j + 0x8000));
        }
        yield btoa(bin);
      }
    }
  }

  /** One step of the in-page upload (begin / chunk / commit / abort), run in the page's own world. */
  private async inPage(
    tabId: number,
    op: 'begin' | 'chunk' | 'commit' | 'abort',
    selector: string,
    data: { name?: string; mime?: string; b64?: string },
  ): Promise<{ name?: string; size?: number }> {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: (step: string, sel: string, d: { name?: string; mime?: string; b64?: string }) => {
        const w = window as any;
        if (step === 'begin') {
          w.__mcpUpload = { name: d.name, mime: d.mime, parts: [] as Uint8Array[] };
          return { ok: true };
        }
        if (step === 'abort') {
          delete w.__mcpUpload;
          return { ok: true };
        }
        const up = w.__mcpUpload;
        if (!up) return { ok: false, error: 'upload state lost (the page was reloaded?)' };
        if (step === 'chunk') {
          const bin = atob(d.b64 || '');
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          up.parts.push(bytes);
          return { ok: true };
        }
        // commit: find the input (also inside open shadow roots), check it, set the file, fire events
        const find = (root: ParentNode): Element | null => {
          const hit = root.querySelector(sel);
          if (hit) return hit;
          for (const el of Array.from(root.querySelectorAll('*'))) {
            const sr = (el as HTMLElement).shadowRoot;
            if (sr) {
              const inner = find(sr);
              if (inner) return inner;
            }
          }
          return null;
        };
        try {
          const input = find(document) as HTMLInputElement | null;
          if (!input) return { ok: false, error: `Element with selector "${sel}" not found` };
          if (input.tagName !== 'INPUT' || input.type !== 'file') {
            return {
              ok: false,
              error: `Element with selector "${sel}" is not a file input (type="file")`,
            };
          }
          const file = new File(up.parts, up.name, { type: up.mime, lastModified: Date.now() });
          const dt = new DataTransfer();
          dt.items.add(file);
          input.files = dt.files;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          return { ok: true, name: file.name, size: file.size };
        } catch (e) {
          return { ok: false, error: e instanceof Error ? e.message : String(e) };
        } finally {
          delete w.__mcpUpload;
        }
      },
      args: [op, selector, data],
    });
    const out = res?.result as
      | { ok: boolean; error?: string; name?: string; size?: number }
      | undefined;
    if (!out) throw new Error('The page did not answer the in-page upload');
    if (!out.ok) throw new Error(out.error || 'in-page upload failed');
    return out;
  }
}

export const fileUploadTool = new FileUploadTool();
