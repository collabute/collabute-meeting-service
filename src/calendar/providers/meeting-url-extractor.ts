const MEETING_URL_PATTERN =
  /https?:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}[^\s<>"']*|https?:\/\/(?:[\w-]+\.)*zoom\.us\/(?:j|my|wc\/join|s)\/[^\s<>"']+|https?:\/\/teams\.microsoft\.com\/[^\s<>"']+|https?:\/\/teams\.live\.com\/[^\s<>"']+|https?:\/\/(?:[\w-]+\.)*webex\.com\/[^\s<>"']+/i;

const TRAILING_PUNCTUATION = /[).,;:!?\]}>]+$/;

/**
 * Returns the first Google Meet, Zoom, Teams or Webex join link found in the
 * given candidates, scanned in order.
 */
export function extractMeetingUrlFromText(
  candidates: Array<string | null | undefined>,
): string | null {
  for (const candidate of candidates) {
    if (!candidate) continue;
    const match = candidate.match(MEETING_URL_PATTERN);
    if (match) {
      return match[0].replace(TRAILING_PUNCTUATION, '');
    }
  }
  return null;
}

/** Lowercased, fragment-free form used to compare meeting links across sources. */
export function normalizeMeetingUrlForComparison(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value.trim());
    url.hash = '';
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    const path = url.pathname.replace(/\/+$/, '').toLowerCase();
    if (host === 'meet.google.com' || host === 'teams.microsoft.com' || host === 'teams.live.com') {
      return `${host}${path}`;
    }
    const pwd = url.searchParams.get('pwd');
    return `${host}${path}${pwd ? `?pwd=${pwd}` : ''}`;
  } catch {
    return value.trim().toLowerCase();
  }
}
