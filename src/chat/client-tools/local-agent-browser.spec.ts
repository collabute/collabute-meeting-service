import { stashScreenshot } from './browser-screenshots';
import type { ClientToolCallInput } from './client-tool-bridge.service';
import {
  type LocalAgentBrowserDeps,
  LocalAgentBrowserCallSchema,
  runLocalAgentBrowserCall,
} from './local-agent-browser';

const user = { id: 'user-1', organizationId: 'org-1' };

function deps(results: Array<Record<string, unknown>>, online = true) {
  const calls: ClientToolCallInput[] = [];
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
  return { calls, deps: { bridge, extension } };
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
