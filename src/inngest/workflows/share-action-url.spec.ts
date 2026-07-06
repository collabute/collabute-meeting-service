import { resolveShareActionUrl } from './share-action-url';

describe('resolveShareActionUrl', () => {
  it('builds the share URL when a token is present', () => {
    const buildShareUrl = (token: string) => `https://app.collabute.com/share/${token}`;

    expect(resolveShareActionUrl('abc123', buildShareUrl)).toBe(
      'https://app.collabute.com/share/abc123',
    );
  });

  it('returns undefined when no token is present', () => {
    const buildShareUrl = (token: string) => `https://app.collabute.com/share/${token}`;

    expect(resolveShareActionUrl(null, buildShareUrl)).toBeUndefined();
  });
});
