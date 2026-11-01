import { isAllowedExtensionOrigin } from './extension-origin';

describe('isAllowedExtensionOrigin', () => {
  const id = 'abcdefghijklmnopabcdefghijklmnop';
  afterEach(() => {
    delete process.env.BROWSER_COMPANION_EXTENSION_IDS;
  });

  it('allows a Chrome extension origin', () => {
    expect(isAllowedExtensionOrigin(`chrome-extension://${id}`)).toBe(true);
  });

  it('refuses web origins and malformed ids', () => {
    expect(isAllowedExtensionOrigin('https://evil.example')).toBe(false);
    expect(isAllowedExtensionOrigin('chrome-extension://short')).toBe(false);
    expect(isAllowedExtensionOrigin(`chrome-extension://${id}/x`)).toBe(false);
  });

  it('limits to configured ids when set', () => {
    process.env.BROWSER_COMPANION_EXTENSION_IDS = 'pppppppppppppppppppppppppppppppp';
    expect(isAllowedExtensionOrigin(`chrome-extension://${id}`)).toBe(false);
    expect(isAllowedExtensionOrigin('chrome-extension://pppppppppppppppppppppppppppppppp')).toBe(true);
  });
});
