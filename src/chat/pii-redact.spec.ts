import { redactPii, redactPiiInUnknown } from './pii-redact';

describe('redactPii', () => {
  it('redacts emails by default', () => {
    const result = redactPii('Email john@example.com for the update.');

    expect(result.redacted).toBe('Email [redacted:email] for the update.');
    expect(result.detected).toEqual([{ type: 'email', count: 1 }]);
  });

  it('keeps emails when explicitly allowed', () => {
    const result = redactPii('Email john@example.com for the update.', { keepEmails: true });

    expect(result.redacted).toBe('Email john@example.com for the update.');
    expect(result.detected).toEqual([]);
  });

  it('redacts phones, ssns, api keys, and credit cards', () => {
    const result = redactPii(
      'Call 415-555-1212, ssn 123-45-6789, card 4242 4242 4242 4242, key sk_test_1234567890abcdefghijklmnop',
    );

    expect(result.redacted).toContain('[redacted:phone]');
    expect(result.redacted).toContain('[redacted:ssn]');
    expect(result.redacted).toContain('[redacted:credit-card]');
    expect(result.redacted).toContain('[redacted:api-key]');
    expect(result.detected).toEqual(
      expect.arrayContaining([
        { type: 'phone', count: 1 },
        { type: 'ssn', count: 1 },
        { type: 'creditCard', count: 1 },
        { type: 'apiKey', count: 1 },
      ]),
    );
  });

  it('redacts nested objects recursively', () => {
    const redacted = redactPiiInUnknown({
      email: 'john@example.com',
      nested: {
        secret: 'Bearer abcdefghijklmnopqrstuvwxyz123456',
      },
      items: ['4111 1111 1111 1111'],
    });

    expect(redacted).toEqual({
      email: '[redacted:email]',
      nested: {
        secret: '[redacted:api-key]',
      },
      items: ['[redacted:credit-card]'],
    });
  });
});
