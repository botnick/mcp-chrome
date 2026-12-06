/**
 * Which MCP session owns the GIF recorder (one per extension) and its cached GIF. Kept apart from
 * gif-recorder.ts so the session sweeper can release it without importing the recorder.
 */
let owner: string | undefined;
let ownedSince = 0;

export function gifOwner(): string | undefined {
  return owner;
}

export function setGifOwner(sessionId: string | undefined): void {
  owner = sessionId;
  ownedSince = Date.now();
}

/** The owner session ended: any session may stop, clear or export again. */
export function releaseGifOwner(sessionId: string): void {
  if (owner === sessionId) owner = undefined;
}

/**
 * A `sessions_alive` list arrived at `listAt`. An owner missing from it is gone, unless it took the
 * recorder after the list was made (the server builds the list just before sending it).
 */
export function releaseGifOwnerIfDead(alive: Set<string>, listAt: number): void {
  if (owner && !alive.has(owner) && ownedSince < listAt - 1000) owner = undefined;
}
