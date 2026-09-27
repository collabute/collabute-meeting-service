import {
  isPublicIpAddress,
  isSameHomepageHost,
  parseHomepageSnippet,
  resolveHomepageRedirect,
} from './homepage-snippet';

describe('parseHomepageSnippet', () => {
  it('reads the title and meta description only', () => {
    const html = `
      <html><head>
        <title>Acme &amp; Co</title>
        <meta name="description" content="Widgets for teams">
        <a href="/about">About</a>
      </head></html>`;

    expect(parseHomepageSnippet(html)).toEqual({
      title: 'Acme & Co',
      description: 'Widgets for teams',
    });
  });
});

describe('homepage redirect guard', () => {
  it('allows the same host and www, and refuses other hosts', () => {
    expect(isSameHomepageHost('www.acme.com', 'acme.com')).toBe(true);
    expect(isSameHomepageHost('acme.com', 'acme.com')).toBe(true);
    expect(isSameHomepageHost('evil.com', 'acme.com')).toBe(false);
    expect(
      resolveHomepageRedirect('https://evil.com/steal', 'https://acme.com', 'acme.com'),
    ).toBeNull();
    expect(resolveHomepageRedirect('https://www.acme.com/en', 'https://acme.com', 'acme.com')).toBe(
      'https://www.acme.com/en',
    );
    expect(resolveHomepageRedirect('http://acme.com', 'https://acme.com', 'acme.com')).toBeNull();
  });
});

describe('isPublicIpAddress', () => {
  it('rejects loopback, private, and link-local addresses', () => {
    expect(isPublicIpAddress('8.8.8.8')).toBe(true);
    expect(isPublicIpAddress('127.0.0.1')).toBe(false);
    expect(isPublicIpAddress('10.1.2.3')).toBe(false);
    expect(isPublicIpAddress('192.168.1.1')).toBe(false);
    expect(isPublicIpAddress('169.254.169.254')).toBe(false);
    expect(isPublicIpAddress('::1')).toBe(false);
    expect(isPublicIpAddress('fe80::1')).toBe(false);
    expect(isPublicIpAddress('fd00::1')).toBe(false);
  });
});
