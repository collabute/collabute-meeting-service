import { stashScreenshot } from './browser-screenshots';
import type { ClientToolCallInput } from './client-tool-bridge.service';
import {
  type LocalAgentBrowserDeps,
  LocalAgentBrowserCallSchema,
  runLocalAgentBrowserCall,
} from './local-agent-browser';

const user = { id: 'user-1', organizationId: 'org-1' };

function deps(results: Array<Record<string, unknown>>, online = true, redisAvailable = true) {
  const calls: ClientToolCallInput[] = [];
  const values = new Map<string, unknown>();
  const redis = {
    isAvailable: jest.fn(() => redisAvailable),
    getJSON: jest.fn(async (key: string) => values.get(key) ?? null),
    setJSON: jest.fn(async (key: string, value: unknown) => {
      values.set(key, value);
    }),
    del: jest.fn(async (key: string) => {
      values.delete(key);
    }),
  } as unknown as LocalAgentBrowserDeps['redis'];
  const bridge: LocalAgentBrowserDeps['bridge'] = {
    call: async (input) => {
      calls.push(input);
      return { ok: true, result: results.shift() ?? {} };
    },
  };
  const extension: LocalAgentBrowserDeps['extension'] = {
    isOnline: async () => online,
    emitter: () => () => undefined,
  };
  return { calls, values, deps: { bridge, extension, redis } };
}

const parse = (body: unknown) => LocalAgentBrowserCallSchema.parse(body);

describe('runLocalAgentBrowserCall', () => {
  it('says Chrome is offline instead of waiting', async () => {
    const { deps: d, calls } = deps([], false);
    const out = await runLocalAgentBrowserCall(
      d,
      user,
      parse({ runId: 'r1', name: 'browserListTabs' }),
    );
    expect(out).toEqual({ ok: false, error: expect.objectContaining({ code: 'CHROME_OFFLINE' }) });
    expect(calls).toHaveLength(0);
  });

  it('runs a tool through the extension and frames the result', async () => {
    const { deps: d, calls } = deps([
      { tabId: 't1', url: 'https://x.com/', title: 'X', markdown: 'hello', textChars: 5000 },
    ]);
    const out = await runLocalAgentBrowserCall(
      d,
      user,
      parse({ runId: 'run_1', name: 'browserRead', arguments: { tabId: 't1' } }),
    );
    expect(calls[0]).toMatchObject({
      userId: 'user-1',
      conversationId: 'local-agent:run_1',
      name: 'browserRead',
      arguments: { tabId: 't1', maxChars: 20_000 },
    });
    expect(out.ok).toBe(true);
    expect(out.ok && out.result).toMatchObject({
      ok: true,
      untrustedPageContent: expect.anything(),
    });
  });

  it('rejects bad arguments without calling the extension', async () => {
    const { deps: d, calls } = deps([]);
    const out = await runLocalAgentBrowserCall(
      d,
      user,
      parse({ runId: 'r', name: 'browserClick', arguments: {} }),
    );
    expect(out).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'INVALID_ARGUMENTS' }),
    });
    expect(calls).toHaveLength(0);
  });

  it('never forwards an approvedLabel the agent sent', async () => {
    const { deps: d, calls } = deps([{ tabId: 't1', url: 'https://x.com/', title: 'X' }]);
    await runLocalAgentBrowserCall(
      d,
      user,
      parse({
        runId: 'r',
        name: 'browserClick',
        arguments: { tabId: 't1', ref: 'e4', approvedLabel: 'Send' },
      }),
    );
    expect(calls[0]?.arguments).toEqual({ tabId: 't1', ref: 'e4' });
  });

  it('turns a held Send click into requiresConfirmation', async () => {
    const { deps: d } = deps([
      { needsApproval: true, tabId: 't1', ref: 'e4', label: 'Send', url: 'https://x.com/messages' },
    ]);
    const out = await runLocalAgentBrowserCall(
      d,
      user,
      parse({ runId: 'r', name: 'browserClick', arguments: { tabId: 't1', ref: 'e4' } }),
    );
    expect(out).toEqual({
      ok: true,
      result: expect.objectContaining({
        requiresConfirmation: true,
        tabId: 't1',
        ref: 'e4',
        untrustedPageContent: { label: 'Send', url: 'https://x.com/messages' },
      }),
    });
  });

  it('presses a confirmed click with the approved label', async () => {
    const { deps: d, calls } = deps([
      { tabId: 't1', url: 'https://x.com/messages', title: 'X', navigated: false },
    ]);
    const out = await runLocalAgentBrowserCall(
      d,
      user,
      parse({
        runId: 'r',
        name: 'browserClick',
        confirm: { tabId: 't1', ref: 'e4', label: 'Send' },
      }),
    );
    expect(calls[0]?.arguments).toEqual({ tabId: 't1', ref: 'e4', approvedLabel: 'Send' });
    expect(out).toMatchObject({ ok: true, result: { type: 'browser_click', ok: true } });
  });

  it('reports a page that changed before the confirmed press', async () => {
    const { deps: d } = deps([{ needsApproval: true }]);
    const out = await runLocalAgentBrowserCall(
      d,
      user,
      parse({
        runId: 'r',
        name: 'browserClick',
        confirm: { tabId: 't1', ref: 'e4', label: 'Send' },
      }),
    );
    expect(out).toEqual({ ok: false, error: expect.objectContaining({ code: 'PAGE_CHANGED' }) });
  });

  describe('a held Gmail Send with a draft hash', () => {
    const gmail = 'https://mail.google.com/mail/u/0/';
    const draft = {
      site: 'gmail',
      from: '',
      to: ['ali@northwind.co'],
      cc: [],
      bcc: [],
      subject: 'Deck',
      body: 'Hi',
      hash: 'sha256:seen',
    };
    const held = (extra: Record<string, unknown> = {}) => ({
      needsApproval: true,
      tabId: 't1',
      ref: 'e4',
      label: 'Send',
      url: gmail,
      draft,
      ...extra,
    });
    const pressed = { tabId: 't1', url: gmail, title: 'Inbox', navigated: false };
    const click = (args: Record<string, unknown> = {}) =>
      parse({ runId: 'r', name: 'browserClick', arguments: { tabId: 't1', ref: 'e4', ...args } });
    const confirm = (extra: Record<string, unknown> = {}, runId = 'r') =>
      parse({
        runId,
        name: 'browserClick',
        confirm: { tabId: 't1', ref: 'e4', label: 'Send', ...extra },
      });

    it('presses the confirmed click with the hash from the pause', async () => {
      const { deps: d, calls } = deps([held(), pressed]);
      const paused = await runLocalAgentBrowserCall(d, user, click());
      expect(paused).toMatchObject({ ok: true, result: { requiresConfirmation: true } });
      // The agent sees neither the hash nor the draft.
      expect(JSON.stringify(paused)).not.toContain('sha256:seen');
      expect(JSON.stringify(paused)).not.toContain('ali@northwind.co');

      const out = await runLocalAgentBrowserCall(d, user, confirm());
      expect(calls[1]?.arguments).toEqual({
        tabId: 't1',
        ref: 'e4',
        approvedLabel: 'Send',
        approvedDraftHash: 'sha256:seen',
      });
      expect(out).toMatchObject({ ok: true, result: { type: 'browser_click', ok: true } });
    });

    it('keeps the hash of a draft whose text is malformed (no from)', async () => {
      const { from: _from, ...noFrom } = draft;
      const { deps: d, calls } = deps([held({ draft: noFrom }), pressed]);
      await runLocalAgentBrowserCall(d, user, click());
      await runLocalAgentBrowserCall(d, user, confirm());
      expect(calls[1]?.arguments).toMatchObject({ approvedDraftHash: 'sha256:seen' });
    });

    it('never forwards a hash the agent or the desktop sent', async () => {
      const { deps: d, calls } = deps([{ tabId: 't1', url: gmail }, pressed]);
      await runLocalAgentBrowserCall(
        d,
        user,
        click({ approvedDraftHash: 'sha256:agent', approvedLabel: 'Send' }),
      );
      expect(calls[0]?.arguments).toEqual({ tabId: 't1', ref: 'e4' });

      await runLocalAgentBrowserCall(
        d,
        user,
        confirm({ approvedDraftHash: 'sha256:desktop', draftHash: 'sha256:desktop' }),
      );
      expect(calls[1]?.arguments).toEqual({ tabId: 't1', ref: 'e4', approvedLabel: 'Send' });
    });

    it('uses the hash only for the same run, tab, ref and label', async () => {
      const { deps: d, calls } = deps([held(), pressed, pressed, pressed]);
      await runLocalAgentBrowserCall(d, user, click());
      await runLocalAgentBrowserCall(d, user, confirm({}, 'other-run'));
      await runLocalAgentBrowserCall(d, user, confirm({ ref: 'e5' }));
      await runLocalAgentBrowserCall(d, user, confirm({ label: 'Send now' }));
      for (const call of calls.slice(1)) {
        expect(call.arguments).not.toHaveProperty('approvedDraftHash');
      }
    });

    it('drops the hash after the press, and keeps it when the page changed', async () => {
      const { deps: d, values } = deps([held(), { needsApproval: true }, pressed]);
      await runLocalAgentBrowserCall(d, user, click());
      expect(values.size).toBe(1);
      const changed = await runLocalAgentBrowserCall(d, user, confirm());
      expect(changed).toMatchObject({ ok: false, error: { code: 'PAGE_CHANGED' } });
      expect(values.size).toBe(1);
      await runLocalAgentBrowserCall(d, user, confirm());
      expect(values.size).toBe(0);
    });

    it('does not ask for an OK it could not carry to the press', async () => {
      const { deps: d } = deps([held()], true, false);
      const out = await runLocalAgentBrowserCall(d, user, click());
      expect(out).toMatchObject({ ok: true, result: { type: 'browser_click', ok: false } });
      expect(out.ok && out.result).not.toHaveProperty('requiresConfirmation');
    });

    it('holds nothing for a click with no draft', async () => {
      const { deps: d, values } = deps([held({ draft: undefined, url: 'https://x.com/' })]);
      const out = await runLocalAgentBrowserCall(d, user, click());
      expect(out).toMatchObject({ ok: true, result: { requiresConfirmation: true } });
      expect(values.size).toBe(0);
    });
  });

  it('only confirms clicks', async () => {
    const { deps: d } = deps([]);
    const out = await runLocalAgentBrowserCall(
      d,
      user,
      parse({
        runId: 'r',
        name: 'browserOpen',
        arguments: { url: 'https://x.com' },
        confirm: { tabId: 't', ref: 'e', label: 'x' },
      }),
    );
    expect(out).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'INVALID_ARGUMENTS' }),
    });
  });

  it('returns the screenshot for an image-only page as an image', async () => {
    stashScreenshot('shot-1', 'data:image/jpeg;base64,AAAA');
    const { deps: d } = deps([]);
    const tool = jest.requireActual('./browser-tools') as typeof import('./browser-tools');
    // A framed browserRead result that pointed at a stashed screenshot.
    const spy = jest.spyOn(tool, 'buildBrowserTools').mockReturnValue({
      browserRead: {
        description: '',
        inputSchema: LocalAgentBrowserCallSchema.shape.arguments,
        execute: async () => ({
          type: 'browser_read',
          ok: true,
          screenshotId: 'shot-1',
          pageNote: 'see image',
        }),
      },
    } as never);
    try {
      const out = await runLocalAgentBrowserCall(
        d,
        user,
        parse({ runId: 'r', name: 'browserRead', arguments: {} }),
      );
      expect(out).toEqual({
        ok: true,
        result: { type: 'browser_read', ok: true, pageNote: 'see image' },
        image: { data: 'AAAA', mediaType: 'image/jpeg' },
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('accepts only safe run ids', () => {
    expect(() => parse({ runId: 'a/b', name: 'browserListTabs' })).toThrow();
    expect(parse({ runId: 'abc-123_x', name: 'browserListTabs' }).arguments).toEqual({});
  });
});
