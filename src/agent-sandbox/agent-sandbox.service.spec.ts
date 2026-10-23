import { boatSlug, jobSandboxName, loginSites } from './agent-sandbox.service';

describe('cloud browser helpers', () => {
  it('makes ids into boat names', () => {
    expect(boatSlug('user_01KHMBQ7xY')).toBe('user-01khmbq7xy');
    expect(jobSandboxName('ck9Abc_d')).toMatch(/^[a-z0-9][a-z0-9-]*$/);
  });

  it('lists sites with a session cookie, without trackers', () => {
    expect(
      loginSites([
        { domain: '.github.com', httpOnly: true },
        { domain: '.doubleclick.net', httpOnly: true },
        { domain: '.example.com', httpOnly: false },
        { domain: 'www.amazon.com', httpOnly: true },
      ]),
    ).toEqual(['amazon.com', 'github.com']);
  });
});
