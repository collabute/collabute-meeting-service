const formatterCache = new Map<string, Intl.DateTimeFormat | null>();

function formatterFor(timeZone: string): Intl.DateTimeFormat | null {
  if (formatterCache.has(timeZone)) return formatterCache.get(timeZone) ?? null;
  let formatter: Intl.DateTimeFormat | null;
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    formatter = null;
  }
  formatterCache.set(timeZone, formatter);
  return formatter;
}

/**
 * Resolves an ICS TZID to an IANA zone Intl understands. Handles vendor
 * prefixes such as "/mozilla.org/20050126_1/Europe/Berlin".
 */
export function resolveIanaTimeZone(tzid: string | null | undefined): string | null {
  const trimmed = tzid?.trim().replace(/^"|"$/g, '');
  if (!trimmed) return null;
  if (formatterFor(trimmed)) return trimmed;
  const segments = trimmed.split('/').filter(Boolean);
  for (const take of [3, 2]) {
    if (segments.length < take) continue;
    const candidate = segments.slice(-take).join('/');
    if (formatterFor(candidate)) return candidate;
  }
  return null;
}

function offsetMs(timeZone: string, epochMs: number): number {
  const formatter = formatterFor(timeZone);
  if (!formatter) return 0;
  const parts = Object.fromEntries(
    formatter.formatToParts(new Date(epochMs)).map((part) => [part.type, part.value]),
  );
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  return asUtc - Math.floor(epochMs / 1000) * 1000;
}

export interface WallClockTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** UTC offset of an IANA zone at an instant, in minutes east of UTC. */
export function timeZoneOffsetMinutes(timeZone: string, instant: Date): number {
  return Math.round(offsetMs(timeZone, instant.getTime()) / 60_000);
}

/** Wall-clock time of an instant in an IANA zone. */
export function utcToWallClock(instant: Date, timeZone: string): WallClockTime {
  const shifted = new Date(
    Math.floor(instant.getTime() / 1000) * 1000 + offsetMs(timeZone, instant.getTime()),
  );
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
  };
}

/** Converts a wall-clock time in an IANA zone to the UTC instant. */
export function wallClockToUtc(wall: WallClockTime, timeZone: string): Date {
  const guess = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
  const firstOffset = offsetMs(timeZone, guess);
  let result = guess - firstOffset;
  const secondOffset = offsetMs(timeZone, result);
  if (secondOffset !== firstOffset) {
    result = guess - secondOffset;
  }
  return new Date(result);
}
