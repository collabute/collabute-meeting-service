import { assertSupportedMeetingUrl, canonicalizeMeetingUrl } from './meeting-url';

describe('calendar meeting URL validation', () => {
  it.each([
    ['https://meet.google.com/abc-defg-hij', 'GOOGLE_MEET'],
    ['https://acme.zoom.us/j/123?pwd=fixture', 'ZOOM'],
  ] as const)('accepts a direct %s URL', (url, platform) => {
    expect(assertSupportedMeetingUrl(url, platform).hostname).toBe(new URL(url).hostname);
  });

  it.each([
    'http://meet.google.com/abc-defg-hij',
    'https://meet.google.com.evil.invalid/abc',
    'https://redirect.invalid/to/zoom',
    'https://user:pass@zoom.us/j/123',
  ])('rejects unsafe or redirected URL %s', (url) => {
    expect(() => assertSupportedMeetingUrl(url)).toThrow();
  });

  it('canonicalizes direct Google Meet and Zoom links', () => {
    expect(
      canonicalizeMeetingUrl('https://meet.google.com/ABC-defg-hij/?x=1#y', 'GOOGLE_MEET'),
    ).toBe('https://meet.google.com/abc-defg-hij');
    expect(
      canonicalizeMeetingUrl('https://acme.zoom.us/j/123456789?utm=x&pwd=secret#x', 'ZOOM'),
    ).toBe('https://acme.zoom.us/j/123456789?pwd=secret');
  });
});
