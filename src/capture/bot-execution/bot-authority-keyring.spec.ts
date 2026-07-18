import {
  CaptureBotAuthoritySealer,
  captureBotAuthorityKeyringFromEnv,
} from './bot-authority-keyring';

const key = Buffer.alloc(32, 7).toString('base64url');

describe('capture BOT authority keyring', () => {
  it('loads active and retired keys for rotation without exposing material', () => {
    const keyring = captureBotAuthorityKeyringFromEnv({
      CAPTURE_BOT_AUTHORITY_ACTIVE_KEY_ID: 'key_2026_07',
      CAPTURE_BOT_AUTHORITY_KEYS_JSON: JSON.stringify({ key_2026_06: key, key_2026_07: key }),
    });
    expect(keyring?.activeKeyId).toBe('key_2026_07');
    expect(keyring?.keys.size).toBe(2);
    const sealed = new CaptureBotAuthoritySealer(keyring).seal({
      organizationId: 'org_1',
      occurrenceId: 'occ_1',
      ownershipId: 'owner_1',
      generation: 1,
    });
    expect(sealed.encryptedCapability).toMatch(/^v1:key_2026_07:/);
    expect(sealed.encryptedCapability).not.toContain(sealed.leaseToken);
  });

  it('fails closed for malformed, partial, and missing keyrings', () => {
    expect(captureBotAuthorityKeyringFromEnv({})).toBeNull();
    expect(() =>
      captureBotAuthorityKeyringFromEnv({ CAPTURE_BOT_AUTHORITY_ACTIVE_KEY_ID: 'k' }),
    ).toThrow('incomplete');
    expect(() =>
      captureBotAuthorityKeyringFromEnv({
        CAPTURE_BOT_AUTHORITY_ACTIVE_KEY_ID: 'k',
        CAPTURE_BOT_AUTHORITY_KEYS_JSON: '{',
      }),
    ).toThrow('invalid');
    expect(() =>
      new CaptureBotAuthoritySealer(null).seal({
        organizationId: 'org_1',
        occurrenceId: 'occ_1',
        ownershipId: 'owner_1',
        generation: 1,
      }),
    ).toThrow('not configured');
  });
});
