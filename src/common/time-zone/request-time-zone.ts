import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';

/** Header the desktop sends with the Mac's own IANA time zone. */
export const TIME_ZONE_HEADER = 'x-collabute-timezone';

const storage = new AsyncLocalStorage<string>();

/** A valid IANA zone name, or null. */
export function validTimeZone(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const zone = value.trim();
  if (!zone || zone.length > 64) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone;
  } catch {
    return null;
  }
}

/** The time zone of the user making the current request, if their app sent one. */
export function requestTimeZone(): string | undefined {
  return storage.getStore();
}

/** The user's zone for this request, else UTC. */
export function userTimeZoneOrUtc(): string {
  return requestTimeZone() ?? 'UTC';
}

/** Runs the rest of the request with the user's time zone available. */
export function requestTimeZoneMiddleware(req: Request, _res: Response, next: NextFunction): void {
  const header = req.headers[TIME_ZONE_HEADER];
  const zone = validTimeZone(Array.isArray(header) ? header[0] : header);
  if (!zone) {
    next();
    return;
  }
  storage.run(zone, () => next());
}

/** Runs `fn` with `zone` as the request time zone (for body-supplied zones). */
export function withRequestTimeZone<T>(zone: string | null | undefined, fn: () => T): T {
  const valid = validTimeZone(zone);
  return valid ? storage.run(valid, fn) : fn();
}

/** e.g. "UTC+04:00" for the zone at `date`. */
export function utcOffsetLabel(zone: string, date: Date): string {
  const part = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' })
    .formatToParts(date)
    .find((p) => p.type === 'timeZoneName')?.value;
  return part === 'GMT' || !part ? 'UTC+00:00' : part.replace('GMT', 'UTC');
}
