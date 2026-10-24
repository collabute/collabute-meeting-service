/**
 * Screenshots from Flow in Chrome, for pages whose content isn't text the
 * reader can get (canvas apps, closed widgets). Tool results go through text
 * sanitizing, which would mangle base64, so the image waits here under an id
 * and is attached when the result is handed to the model.
 */

const TTL_MS = 10 * 60_000;
const MAX_ENTRIES = 40;
/** A scaled JPEG is ~100–300KB; refuse anything absurd. */
const MAX_DATA_CHARS = 2_000_000;

interface Shot {
  data: string;
  mediaType: string;
  at: number;
}

const shots = new Map<string, Shot>();

function sweep(now: number): void {
  for (const [id, shot] of shots) {
    if (now - shot.at > TTL_MS) shots.delete(id);
  }
  while (shots.size > MAX_ENTRIES) {
    const oldest = shots.keys().next().value;
    if (oldest === undefined) break;
    shots.delete(oldest);
  }
}

/** Keeps a `data:image/...;base64,` screenshot; null when it isn't one. */
export function stashScreenshot(id: string, dataUrl: unknown): boolean {
  if (typeof dataUrl !== 'string' || dataUrl.length > MAX_DATA_CHARS) return false;
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) return false;
  const now = Date.now();
  sweep(now);
  shots.set(id, { mediaType: match[1], data: match[2], at: now });
  return true;
}

/** The screenshot for a result; it stays until it expires (results can be replayed). */
export function screenshotFor(id: string): Shot | null {
  return shots.get(id) ?? null;
}
