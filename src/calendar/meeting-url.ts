/** Video-conference platforms recognised on synced calendar events. */
export type MeetingPlatform = 'GOOGLE_MEET' | 'ZOOM';

export function assertSupportedMeetingUrl(value: string, platform?: MeetingPlatform): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Meeting URL is invalid');
  }

  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('Meeting URL must be an HTTPS URL without credentials');
  }

  const host = url.hostname.toLowerCase();
  const detected =
    host === 'meet.google.com'
      ? 'GOOGLE_MEET'
      : host === 'zoom.us' || host.endsWith('.zoom.us')
        ? 'ZOOM'
        : undefined;
  if (!detected || (platform && detected !== platform)) {
    throw new Error('Meeting URL must be a direct Google Meet or Zoom URL');
  }
  return url;
}

export function canonicalizeMeetingUrl(value: string, platform: MeetingPlatform): string {
  const url = assertSupportedMeetingUrl(value.trim(), platform);
  url.hash = '';
  url.hostname = url.hostname.toLowerCase();

  if (platform === 'GOOGLE_MEET') {
    if (!/^\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/i.test(url.pathname)) {
      throw new Error('Google Meet URL must contain a canonical meeting code');
    }
    url.pathname = `/${url.pathname.split('/').filter(Boolean)[0].toLowerCase()}`;
    url.search = '';
  } else {
    const path = url.pathname.replace(/\/$/, '');
    if (!/^\/(?:j\/\d{6,15}|wc\/join\/\d{6,15}|my\/[a-z0-9._-]+)$/i.test(path)) {
      throw new Error('Zoom URL must be a direct join URL');
    }
    url.pathname = path;
    const password = url.searchParams.get('pwd');
    url.search = '';
    if (password) url.searchParams.set('pwd', password);
  }
  return url.toString();
}
