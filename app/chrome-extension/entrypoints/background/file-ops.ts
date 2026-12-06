/**
 * File operations the extension asks the native host to do (prepareFile, readBase64File,
 * cleanupFile). The request goes out on the native port and the answer comes back on it:
 * both ends live in this service worker, so they are plain function calls. Messaging through
 * chrome.runtime.sendMessage does not work here, because a service worker never receives a
 * message it sent itself.
 */

type NativeSender = (message: object) => boolean;

let sendToNative: NativeSender | null = null;
const pending = new Map<string, (payload: any) => void>();

/** native-host.ts registers how to write to the native port. */
export function setNativeSender(fn: NativeSender): void {
  sendToNative = fn;
}

/** native-host.ts hands every file_operation_response it receives to this. */
export function deliverFileOperationResponse(message: any): void {
  const id = message?.responseToRequestId;
  const done = typeof id === 'string' ? pending.get(id) : undefined;
  if (done) done(message.payload ?? {});
}

/** The host's answer to one file operation; `success: false` carries the host's own error text. */
export function fileOperation(
  payload: Record<string, unknown>,
  timeoutMs = 30000,
): Promise<Record<string, any>> {
  return new Promise((resolve) => {
    const requestId = `file-op-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
    const finish = (result: Record<string, any>) => {
      clearTimeout(timer);
      pending.delete(requestId);
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ success: false, error: `native host did not answer within ${timeoutMs} ms` }),
      timeoutMs,
    );
    pending.set(requestId, finish);
    const sent = sendToNative?.({ type: 'file_operation', requestId, payload }) ?? false;
    if (!sent) finish({ success: false, error: 'native host not connected' });
  });
}
