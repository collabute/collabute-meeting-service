import type { CapturePlatform } from './capture.types';

export function assertSupportedMeetingUrl(value: string, platform?: CapturePlatform): URL {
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
