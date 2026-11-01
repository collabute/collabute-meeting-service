import {
  requestTimeZone,
  requestTimeZoneMiddleware,
  userTimeZoneOrUtc,
  utcOffsetLabel,
  validTimeZone,
} from './request-time-zone';

describe('request time zone', () => {
  it('validates IANA zones', () => {
    expect(validTimeZone('Asia/Dubai')).toBe('Asia/Dubai');
    expect(validTimeZone('Not/AZone')).toBeNull();
    expect(validTimeZone('')).toBeNull();
    expect(validTimeZone(42)).toBeNull();
  });

  it('exposes the header zone for the rest of the request', (done) => {
    const req = { headers: { 'x-collabute-timezone': 'Asia/Dubai' } } as never;
    requestTimeZoneMiddleware(req, {} as never, () => {
      setTimeout(() => {
        expect(requestTimeZone()).toBe('Asia/Dubai');
        expect(userTimeZoneOrUtc()).toBe('Asia/Dubai');
        done();
      }, 0);
    });
  });

  it('falls back to UTC without a valid header', (done) => {
    const req = { headers: { 'x-collabute-timezone': 'bogus' } } as never;
    requestTimeZoneMiddleware(req, {} as never, () => {
      expect(requestTimeZone()).toBeUndefined();
      expect(userTimeZoneOrUtc()).toBe('UTC');
      done();
    });
  });

  it('labels offsets, including DST zones', () => {
    expect(utcOffsetLabel('Asia/Dubai', new Date('2026-11-01T12:00:00Z'))).toBe('UTC+04:00');
    expect(utcOffsetLabel('America/New_York', new Date('2026-07-01T12:00:00Z'))).toBe('UTC-04:00');
    expect(utcOffsetLabel('UTC', new Date())).toBe('UTC+00:00');
  });
});
