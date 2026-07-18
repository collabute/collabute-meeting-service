import { ShareLinkService } from './share-link.service';

function createService() {
  const drizzle = {} as never;
  const transcriptionService = {} as never;
  return new ShareLinkService(drizzle, transcriptionService);
}

describe('ShareLinkService', () => {
  describe('buildShareUrl', () => {
    const service = createService();
    const originalEnv = process.env.SHARE_BASE_URL;

    afterEach(() => {
      process.env.SHARE_BASE_URL = originalEnv;
    });

    it('builds a URL from the default base when SHARE_BASE_URL is unset', () => {
      delete process.env.SHARE_BASE_URL;
      expect(service.buildShareUrl('abc123')).toBe('https://collabute.com/share/abc123');
    });

    it('builds a URL from SHARE_BASE_URL when set', () => {
      process.env.SHARE_BASE_URL = 'https://staging.collabute.com/share';
      expect(service.buildShareUrl('abc123')).toBe('https://staging.collabute.com/share/abc123');
    });
  });
});
