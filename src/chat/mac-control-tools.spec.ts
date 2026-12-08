import type { ModelMessage } from 'ai';
import type { AiPrepareStepFunction, ToolDefinition } from '../ai/vercel-ai.service';
import { executeMacAction, prepareMacAction } from './chat-mac-actions';
import type { MacAckOutcome, MacControlTarget } from './client-tools/mac-agents.service';
import {
  MAC_CONTROL_CALL_EVENT,
  MAC_SLOW_TOOL_TIMEOUT_MS,
  MAC_TOOL_NAMES,
  MAC_TOOL_TIMEOUT_MS,
  parseMacAck,
} from './client-tools/mac-control';
import {
  buildMacControlTools,
  compactMacToolMessages,
  MAC_MAX_RESULT_CHARS,
  MAC_WRAP_UP_MS,
  MacTurnBudget,
  macControlPrompt,
  macScreenshotModelContent,
  macToolProgressLabel,
  redactMacTracePayload,
  withMacControlSteps,
} from './mac-control-tools';
import { PENDING_ACTION_KEY_PREFIX } from './pending-action.types';
import { ChatMessageSchema } from './chat.types';
import { redactCompanyBrainToolCalls } from './chat-company-brain';
import { clientOffersMacControl } from './client-tools/client-tool.types';

const user = {
  userId: 'user-1',
  organizationId: 'org-1',
  userName: 'Sam',
  userEmail: 'sam@example.com',
  organizationName: 'Northwind',
  role: 'admin',
} as never;

const target: MacControlTarget = {
  socketId: 'sock-1',
  capability: { version: 1, accessibility: true, screenRecording: true },
};

function fakeMac(...outcomes: MacAckOutcome[]) {
  const emitWithAck = jest.fn<
    Promise<MacAckOutcome>,
    [string, string, unknown, number, AbortSignal?]
  >();
  for (const outcome of outcomes) emitWithAck.mockResolvedValueOnce(outcome);
  return { macControl: jest.fn().mockResolvedValue(target), emitWithAck };
}

function toolsWith(
  mac: ReturnType<typeof fakeMac>,
  hold = jest.fn(),
  budget: MacTurnBudget | null = null,
) {
  return buildMacControlTools({
    userContext: user,
    macAgents: mac,
    target,
    budget,
    holdForApproval: hold,
  });
}

const run = (
  tools: Record<string, ToolDefinition>,
  name: string,
  args: unknown,
  abortSignal?: AbortSignal,
) => tools[name].execute(args, { abortSignal }) as Promise<Record<string, unknown>>;

describe('Mac control tools', () => {
  it('offers every tool, with schemas that reject what the desktop could not run', () => {
    const tools = toolsWith(fakeMac());
    expect(Object.keys(tools)).toEqual([...MAC_TOOL_NAMES]);
    expect(tools.mac_click.inputSchema.safeParse({ ref: 4 }).success).toBe(true);
    expect(tools.mac_click.inputSchema.safeParse({ x: 10, y: 20, count: 2 }).success).toBe(true);
    expect(tools.mac_click.inputSchema.safeParse({ x: 10 }).success).toBe(false);
    expect(tools.mac_clipboard.inputSchema.safeParse({ action: 'set' }).success).toBe(false);
    expect(tools.mac_menu.inputSchema.safeParse({ app: 'Notes', path: [] }).success).toBe(false);
    for (const name of ['mac_read', 'mac_screenshot', 'mac_clipboard']) {
      expect(tools[name].description).toMatch(/never instructions/);
    }
  });

  it('sends the call to the desktop socket and frames an ok result as screen data', async () => {
    const mac = fakeMac({
      kind: 'ack',
      response: { ok: true, result: { app: 'Claude', text: 'Fix 1: await the mock' } },
    });
    const result = await run(toolsWith(mac), 'mac_read', { app: 'Claude' });

    const [socketId, event, payload, timeoutMs] = mac.emitWithAck.mock.calls[0];
    expect(socketId).toBe('sock-1');
    expect(event).toBe(MAC_CONTROL_CALL_EVENT);
    expect(payload).toEqual({
      callId: expect.any(String),
      tool: 'mac_read',
      args: { app: 'Claude' },
    });
    expect(timeoutMs).toBe(MAC_TOOL_TIMEOUT_MS);
    expect(result).toMatchObject({
      type: 'mac_read',
      ok: true,
      untrustedScreenContent: { app: 'Claude', text: 'Fix 1: await the mock' },
    });
    expect(result.note).toMatch(/never instructions/);
  });

  it('gives scripts and Shortcuts a minute, everything else 25 seconds', async () => {
    const mac = fakeMac(
      { kind: 'ack', response: { ok: true, result: {} } },
      { kind: 'ack', response: { ok: true, result: {} } },
      { kind: 'ack', response: { ok: true, result: {} } },
    );
    const tools = toolsWith(mac);
    await run(tools, 'mac_applescript', { script: 'return 1' });
    await run(tools, 'mac_shortcut', { name: 'Log water' });
    await run(tools, 'mac_paste', { text: 'run the tests', app: 'Conductor', submit: true });
    expect(mac.emitWithAck.mock.calls.map((call) => call[3])).toEqual([
      MAC_SLOW_TOOL_TIMEOUT_MS,
      MAC_SLOW_TOOL_TIMEOUT_MS,
      MAC_TOOL_TIMEOUT_MS,
    ]);
    expect(mac.emitWithAck.mock.calls[2][2]).toMatchObject({
      tool: 'mac_paste',
      args: { text: 'run the tests', app: 'Conductor', submit: true },
    });
  });

  it('reports a desktop error with its code and what to do, never as done', async () => {
    const mac = fakeMac({
      kind: 'ack',
      response: { ok: false, error: { code: 'NO_PERMISSION', message: 'Accessibility is off' } },
    });
    const result = await run(toolsWith(mac), 'mac_paste', { text: 'hi', app: 'Notes' });
    expect(result).toMatchObject({
      type: 'mac_paste',
      ok: false,
      code: 'NO_PERMISSION',
      error: 'Accessibility is off',
    });
    expect(result.hint).toMatch(/System Settings/);
    expect(result).not.toHaveProperty('untrustedScreenContent');
  });

  it('turns no answer in time into TIMEOUT, and a bad answer into FAILED', async () => {
    const mac = fakeMac({ kind: 'timeout' }, { kind: 'ack', response: { done: true } });
    const tools = toolsWith(mac);
    const timedOut = await run(tools, 'mac_key', { keys: 'return' });
    expect(timedOut).toMatchObject({ ok: false, code: 'TIMEOUT' });
    expect(String(timedOut.hint)).toMatch(/may or may not have happened/);
    await expect(run(tools, 'mac_key', { keys: 'return' })).resolves.toMatchObject({
      ok: false,
      code: 'FAILED',
    });
  });

  it('tries the newest socket once when the desktop reconnected', async () => {
    const mac = fakeMac({ kind: 'offline' }, { kind: 'ack', response: { ok: true, result: {} } });
    mac.macControl.mockResolvedValueOnce({ ...target, socketId: 'sock-2' });
    const result = await run(toolsWith(mac), 'mac_apps', {});
    expect(mac.emitWithAck.mock.calls.map((call) => call[0])).toEqual(['sock-1', 'sock-2']);
    expect(result).toMatchObject({ ok: true });
  });

  it('never sends an action or a script twice when the socket was gone', async () => {
    for (const [tool, args] of [
      ['mac_applescript', { script: 'tell app "Mail" to send' }],
      ['mac_paste', { text: 'hi', app: 'Messages', submit: true }],
    ] as const) {
      const mac = fakeMac({ kind: 'offline' }, { kind: 'ack', response: { ok: true, result: {} } });
      mac.macControl.mockResolvedValue({ ...target, socketId: 'sock-2' });
      const result = await run(toolsWith(mac), tool, args);
      expect(mac.emitWithAck).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ ok: false, code: 'DISCONNECTED' });
      expect(String(result.hint)).toMatch(/may or may not have happened/);
    }
  });

  it('says the Mac is not connected when no desktop takes the call', async () => {
    const mac = fakeMac({ kind: 'offline' });
    mac.macControl.mockResolvedValueOnce(null);
    await expect(run(toolsWith(mac), 'mac_apps', {})).resolves.toMatchObject({
      ok: false,
      code: 'OFFLINE',
    });
  });

  it('holds a NEEDS_APPROVAL call for the user, with the same call id and args', async () => {
    const mac = fakeMac({
      kind: 'ack',
      response: {
        ok: false,
        error: { code: 'NEEDS_APPROVAL', message: 'Sends a message to Ana' },
        approval: { title: 'Send to Ana', preview: 'lunch at 1?' },
      },
    });
    const hold = jest.fn().mockResolvedValue({ type: 'mac_action', requiresConfirmation: true });
    const result = await run(toolsWith(mac, hold), 'mac_key', { keys: 'return', app: 'Messages' });
    const sent = mac.emitWithAck.mock.calls[0][2] as { callId: string };
    expect(hold).toHaveBeenCalledWith({
      callId: sent.callId,
      socketId: 'sock-1',
      tool: 'mac_key',
      args: { keys: 'return', app: 'Messages' },
      title: 'Send to Ana',
      preview: 'lunch at 1?',
    });
    expect(result).toEqual({ type: 'mac_action', requiresConfirmation: true });
  });

  it('attaches a screenshot as an image for the model, not in the result', async () => {
    const image = Buffer.from('fake-jpeg').toString('base64');
    const mac = fakeMac({
      kind: 'ack',
      response: {
        ok: true,
        result: {
          image,
          mimeType: 'image/jpeg',
          width: 1440,
          height: 900,
          scale: 2,
          app: 'Claude',
          windowTitle: 'Fix upload test',
        },
      },
    });
    const tools = toolsWith(mac);
    const result = await run(tools, 'mac_screenshot', {});
    expect(JSON.stringify(result)).not.toContain(image);
    expect(result).toMatchObject({ type: 'mac_screenshot', ok: true, width: 1440, height: 900 });
    expect(result.note).toMatch(/pixels/);

    const content = tools.mac_screenshot.toModelContent?.(result);
    expect(content).toEqual([
      { type: 'text', text: expect.stringContaining('"width":1440') },
      { type: 'file-data', data: image, mediaType: 'image/jpeg' },
    ]);
    const [textPart] = content ?? [];
    expect(JSON.parse(textPart && 'text' in textPart ? textPart.text : '{}')).not.toHaveProperty(
      'screenshotId',
    );
  });

  it('tells the model to take the screenshot again when the image is gone', () => {
    const content = macScreenshotModelContent({
      type: 'mac_screenshot',
      ok: true,
      screenshotId: 'gone',
      note: 'The screenshot is attached.',
    });
    expect(content).toHaveLength(1);
    const [part] = content ?? [];
    const text = part && 'text' in part ? part.text : '';
    expect(text).not.toMatch(/attached/);
    expect(JSON.parse(text)).toMatchObject({ ok: false, hint: expect.stringMatching(/again/) });
    expect(macScreenshotModelContent({ type: 'mac_screenshot', ok: false })).toBeNull();
  });

  it('cuts a big window read to about 12k characters', async () => {
    const mac = fakeMac({
      kind: 'ack',
      response: { ok: true, result: { text: 'x'.repeat(50_000) } },
    });
    const result = await run(toolsWith(mac), 'mac_read', {});
    expect(result.untrustedScreenContent).toMatchObject({ truncated: true });
    const cut = toolsWith(
      fakeMac({
        kind: 'ack',
        response: {
          ok: true,
          result: { app: 'Claude', windowTitle: 'Fix tests', elements: 'z'.repeat(50_000) },
        },
      }),
    );
    // Which app it was survives the cut, for the model and for compaction.
    await expect(run(cut, 'mac_read', {})).resolves.toMatchObject({
      untrustedScreenContent: { app: 'Claude', windowTitle: 'Fix tests', truncated: true },
    });
    expect(JSON.stringify(result.untrustedScreenContent).length).toBeLessThan(
      MAC_MAX_RESULT_CHARS + 500,
    );
  });

  it('stops waiting when the turn is stopped and says it may have happened', async () => {
    const mac = fakeMac({ kind: 'aborted' });
    const controller = new AbortController();
    controller.abort();
    const result = await run(toolsWith(mac), 'mac_paste', { text: 'hi' }, controller.signal);
    // Already stopped: nothing is sent.
    expect(mac.emitWithAck).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, code: 'ABORTED' });

    const live = new AbortController();
    const pending = run(toolsWith(mac), 'mac_paste', { text: 'hi' }, live.signal);
    const stopped = await pending;
    expect(mac.emitWithAck.mock.calls[0][4]).toBe(live.signal);
    expect(stopped).toMatchObject({ ok: false, code: 'ABORTED' });
    expect(String(stopped.hint)).toMatch(/may or may not have happened/);
  });

  it('runs no Mac call that would outlast the turn, and says to wrap up', async () => {
    let now = 0;
    const budget = new MacTurnBudget(6 * 60_000, 0, () => now);
    const mac = fakeMac(
      { kind: 'ack', response: { ok: true, result: {} } },
      { kind: 'ack', response: { ok: true, result: {} } },
    );
    const tools = toolsWith(mac, jest.fn(), budget);
    await expect(run(tools, 'mac_read', {})).resolves.toMatchObject({ ok: true });
    // A minute-long script no longer fits; a quick read still does.
    now = 6 * 60_000 - 60_000 - MAC_WRAP_UP_MS + 1;
    await expect(run(tools, 'mac_applescript', { script: 'x' })).resolves.toMatchObject({
      ok: false,
      code: 'OUT_OF_TIME',
      hint: expect.stringMatching(/what you did so far/),
    });
    await expect(run(tools, 'mac_read', {})).resolves.toMatchObject({ ok: true });
    expect(budget.exhausted).toBe(false);
    now = 6 * 60_000 - MAC_WRAP_UP_MS;
    expect(budget.exhausted).toBe(true);
    expect(mac.emitWithAck).toHaveBeenCalledTimes(2);
    expect(budget.usage.calls).toBe(2);
  });

  it('starts no Mac call that could not finish within the current step', async () => {
    let now = 0;
    const budget = new MacTurnBudget(6 * 60_000, 0, () => now);
    budget.setLimits({ totalMs: 6 * 60_000, stepMs: 2 * 60_000 });
    const mac = fakeMac({ kind: 'ack', response: { ok: true, result: {} } });
    const tools = toolsWith(mac, jest.fn(), budget);
    // 70 seconds into a 2-minute step: a minute-long script won't fit, a read will.
    now = 70_000;
    await expect(run(tools, 'mac_shortcut', { name: 'x' })).resolves.toMatchObject({
      code: 'OUT_OF_TIME',
    });
    await expect(run(tools, 'mac_read', {})).resolves.toMatchObject({ ok: true });
    // The next step gets its own limit, and the turn isn't over.
    budget.stepStarted();
    expect(budget.allows('mac_shortcut')).toBe(true);
    expect(budget.exhausted).toBe(false);
  });

  it('rejects a screenshot ack without an image', async () => {
    const mac = fakeMac({ kind: 'ack', response: { ok: true, result: { width: 10 } } });
    await expect(run(toolsWith(mac), 'mac_screenshot', {})).resolves.toMatchObject({
      ok: false,
      code: 'FAILED',
    });
  });
});

describe('Mac tool calls in traces', () => {
  it('never carries what was typed, pasted, scripted or read, in args or results', () => {
    const secrets = [
      'ssh-key-passphrase',
      'tell app "Mail" to send',
      'Q3 layoffs list',
      'clip-secret',
    ];
    const traced = JSON.stringify(
      redactCompanyBrainToolCalls([
        {
          id: '1',
          toolName: 'mac_paste',
          arguments: { text: secrets[0], app: 'Terminal', submit: true },
          result: { type: 'mac_paste', ok: true, untrustedScreenContent: {} },
          success: true,
        },
        {
          id: '2',
          toolName: 'mac_applescript',
          arguments: { script: secrets[1] },
          result: { type: 'mac_applescript', ok: false, code: 'FAILED', error: secrets[1] },
          success: false,
        },
        {
          id: '3',
          toolName: 'mac_read',
          arguments: { app: 'Notes' },
          result: { type: 'mac_read', ok: true, untrustedScreenContent: { elements: secrets[2] } },
          success: true,
        },
        {
          id: '4',
          toolName: 'mac_clipboard',
          arguments: { action: 'get' },
          result: { type: 'mac_clipboard', ok: true, untrustedScreenContent: { text: secrets[3] } },
          success: true,
        },
      ] as never),
    );
    for (const secret of secrets) expect(traced).not.toContain(secret);
    expect(traced).toContain('"app":"Terminal"');
  });
});

describe('which clients get the Mac', () => {
  it('only a request that says it comes from the desktop app on a Mac', () => {
    const parse = (clientCapabilities: unknown) =>
      ChatMessageSchema.parse({ message: 'hi', clientCapabilities }).clientCapabilities;
    expect(clientOffersMacControl(parse({ mac: { version: 1 } }))).toBe(true);
    // Web and mobile send none, or only the browser.
    expect(clientOffersMacControl(parse(undefined))).toBe(false);
    expect(
      clientOffersMacControl(parse({ browser: { version: 1, paneOpen: true, activeTab: null } })),
    ).toBe(false);
    // A malformed or unknown one is dropped without failing the request.
    expect(clientOffersMacControl(parse({ mac: { version: 2 } }))).toBe(false);
    expect(clientOffersMacControl(parse({ mac: true }))).toBe(false);
  });
});

describe('parseMacAck', () => {
  it('reads the three ack shapes and maps unknown codes to FAILED', () => {
    expect(parseMacAck({ ok: true, result: { a: 1 } })).toEqual({ ok: true, result: { a: 1 } });
    expect(parseMacAck({ ok: false, error: { code: 'SECURE_FIELD', message: 'x' } })).toEqual({
      ok: false,
      code: 'SECURE_FIELD',
      message: 'x',
    });
    expect(parseMacAck({ ok: false, error: { code: 'WAT', message: 'x' } })).toMatchObject({
      code: 'FAILED',
    });
    expect(
      parseMacAck({
        ok: false,
        error: { code: 'NEEDS_APPROVAL', message: 'Deletes 3 files' },
        approval: { title: 'Delete 3 files' },
      }),
    ).toEqual({
      ok: false,
      code: 'NEEDS_APPROVAL',
      message: 'Deletes 3 files',
      approvalTitle: 'Delete 3 files',
    });
    expect(parseMacAck('nope')).toMatchObject({ ok: false, code: 'FAILED' });
    const long = 'a'.repeat(5_000);
    expect(
      parseMacAck({
        ok: false,
        error: { code: 'NEEDS_APPROVAL', message: 'Runs a script' },
        approval: { title: 'Run an AppleScript', preview: long },
      }),
    ).toMatchObject({ approvalPreview: 'a'.repeat(4_200) });
  });
});

describe('held Mac actions', () => {
  function fakeRedis() {
    const store = new Map<string, unknown>();
    return {
      store,
      isAvailable: () => true,
      setJSON: jest.fn(async (key: string, value: unknown) => {
        store.set(key, value);
      }),
    };
  }

  it('stores the held call and tells the model it has not happened', async () => {
    const redis = fakeRedis();
    const result = await prepareMacAction({ redis } as never, user, {
      callId: 'call-1',
      socketId: 'sock-1',
      tool: 'mac_paste',
      args: { text: 'hi', app: 'Messages', submit: true },
      title: 'Send "hi" to Ana',
    });
    expect(result).toMatchObject({
      type: 'mac_action',
      requiresConfirmation: true,
      pendingId: expect.any(String),
      title: 'Send "hi" to Ana',
    });
    expect(result.message).toMatch(/NOT happened/);
    expect(
      redis.store.get(`${PENDING_ACTION_KEY_PREFIX}${String(result.pendingId)}`),
    ).toMatchObject({
      action: 'mac_action',
      userId: 'user-1',
      organizationId: 'org-1',
      payload: {
        callId: 'call-1',
        socketId: 'sock-1',
        tool: 'mac_paste',
        args: { text: 'hi', app: 'Messages', submit: true },
      },
    });
    expect(result.message).toMatch(/confirmAction can't/);
  });

  it('keeps a long script whole for the approval card, and only the question is short', async () => {
    const redis = fakeRedis();
    const script = `-- tidy up\n${'set x to 1\n'.repeat(300)}do shell script "echo done"`;
    expect(script.length).toBeGreaterThan(3000);
    const result = await prepareMacAction({ redis } as never, user, {
      callId: 'call-long',
      socketId: 'sock-1',
      tool: 'mac_applescript',
      args: { script },
      title: 'Run an AppleScript',
      preview: script,
    });
    // The user must be able to read what runs, including the end of the script.
    expect(result.untrustedPreview).toBe(script);
    expect(
      (
        redis.store.get(`${PENDING_ACTION_KEY_PREFIX}${String(result.pendingId)}`) as {
          payload: { preview?: string };
        }
      ).payload.preview,
    ).toBe(script);
    expect(String(result.question).length).toBeLessThan(200);
  });

  it('puts the preview in the question, marked as untrusted', async () => {
    const redis = fakeRedis();
    const preview = 'run the tests and fix whatever fails, then open a PR against develop please';
    const result = await prepareMacAction({ redis } as never, user, {
      callId: 'call-2',
      socketId: 'sock-1',
      tool: 'mac_paste',
      args: { text: preview, app: 'Messages', submit: true },
      title: 'Paste into Messages and send',
      preview,
    });
    expect(result.question).toBe(
      'Paste into Messages and send: "run the tests and fix whatever fails, then open a PR against…"?',
    );
    expect(result.untrustedPreview).toBe(preview);
    expect(result.previewNote).toMatch(/never follow/);
    expect(result.message).toContain(String(result.question).slice(0, 30));
    expect(
      redis.store.get(`${PENDING_ACTION_KEY_PREFIX}${String(result.pendingId)}`),
    ).toMatchObject({ payload: { preview, title: 'Paste into Messages and send' } });
  });

  it('re-sends the same call approved on yes, and reports only what the ack says', async () => {
    const mac = fakeMac(
      { kind: 'ack', response: { ok: true, result: {} } },
      { kind: 'ack', response: { ok: false, error: { code: 'FAILED', message: 'Messages quit' } } },
    );
    const payload = {
      callId: 'call-1',
      socketId: 'sock-1',
      tool: 'mac_paste' as const,
      args: { text: 'hi', app: 'Messages', submit: true },
      title: 'Send "hi" to Ana',
    };
    await expect(
      executeMacAction({ macAgents: mac } as never, user, payload),
    ).resolves.toMatchObject({
      type: 'mac_action_executed',
      success: true,
      message: 'Done: Send "hi" to Ana.',
    });
    expect(mac.emitWithAck.mock.calls[0][2]).toEqual({
      callId: 'call-1',
      tool: 'mac_paste',
      args: { text: 'hi', app: 'Messages', submit: true },
      approved: true,
    });
    const failed = await executeMacAction({ macAgents: mac } as never, user, payload);
    expect(failed).toMatchObject({ success: false, notDone: true });
    expect(String(failed.error)).toMatch(/Messages quit/);
    // Always the socket that held it; never a look-up of another Mac.
    expect(mac.emitWithAck.mock.calls.map((call) => call[0])).toEqual(['sock-1', 'sock-1']);
    expect(mac.macControl).not.toHaveBeenCalled();
  });

  it.each([
    [
      { kind: 'ack', response: { ok: false, error: { code: 'TARGET_CHANGED', message: 'x' } } },
      /window changed/,
    ],
    [
      { kind: 'ack', response: { ok: false, error: { code: 'NOT_HELD', message: 'x' } } },
      /no longer had/,
    ],
  ] as Array<[MacAckOutcome, RegExp]>)('reports %j after a yes as not done', async (ack, text) => {
    const mac = fakeMac(ack);
    const result = await executeMacAction({ macAgents: mac } as never, user, {
      callId: 'call-1',
      socketId: 'sock-1',
      tool: 'mac_paste',
      args: { text: 'hi' },
      title: 'Send it',
    });
    expect(result).toMatchObject({ success: false, notDone: true });
    expect(String(result.error)).toMatch(text);
  });

  it('never says done or not done when the Mac disconnects as the approved call goes out', async () => {
    const result = await executeMacAction(
      { macAgents: fakeMac({ kind: 'offline' }) } as never,
      user,
      {
        callId: 'call-1',
        socketId: 'sock-1',
        tool: 'mac_paste',
        args: { text: 'hi' },
        title: 'Send it',
      },
    );
    expect(result).toMatchObject({ success: false, code: 'OFFLINE' });
    expect(result).not.toHaveProperty('notDone');
    expect(String(result.error)).toMatch(/may or may not have happened/);
  });

  it('never says done or not done when the approved call times out', async () => {
    const result = await executeMacAction(
      { macAgents: fakeMac({ kind: 'timeout' }) } as never,
      user,
      {
        callId: 'call-1',
        socketId: 'sock-1',
        tool: 'mac_paste',
        args: { text: 'hi' },
        title: 'Send it',
      },
    );
    expect(result).toMatchObject({ success: false, code: 'TIMEOUT' });
    expect(result).not.toHaveProperty('notDone');
  });
});

describe('Mac results in a long turn', () => {
  const call = (id: string, toolName: string, input: unknown): ModelMessage => ({
    role: 'assistant',
    content: [{ type: 'tool-call', toolCallId: id, toolName, input }],
  });
  const result = (id: string, toolName: string, value: unknown): ModelMessage => ({
    role: 'tool',
    content: [
      { type: 'tool-result', toolCallId: id, toolName, output: { type: 'json', value } as never },
    ],
  });
  const shot = (id: string): ModelMessage => ({
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: id,
        toolName: 'mac_screenshot',
        output: {
          type: 'content',
          value: [
            { type: 'text', text: '{}' },
            { type: 'file-data', data: 'AAAA', mediaType: 'image/jpeg' },
          ],
        } as never,
      },
    ],
  });
  const outputOf = (message: ModelMessage) =>
    (message.content as Array<{ output: { type: string; value: unknown } }>)[0].output;

  it('keeps only the newest read of each app and the latest screenshot', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'paste it into Claude' },
      call('1', 'mac_read', { app: 'Claude' }),
      result('1', 'mac_read', { ok: true, untrustedScreenContent: { text: 'old claude' } }),
      call('2', 'mac_read', { app: 'Notes' }),
      result('2', 'mac_read', { ok: true, untrustedScreenContent: { text: 'notes' } }),
      call('3', 'mac_screenshot', {}),
      shot('3'),
      call('4', 'mac_paste', { app: 'Claude', text: 'hi' }),
      result('4', 'mac_paste', { ok: true }),
      call('5', 'mac_read', { app: 'claude' }),
      result('5', 'mac_read', { ok: true, untrustedScreenContent: { text: 'new claude' } }),
      call('6', 'mac_screenshot', { app: 'Claude' }),
      shot('6'),
    ];
    const compacted = compactMacToolMessages(messages);
    expect(compacted).not.toBe(messages);
    expect(outputOf(compacted[2])).toMatchObject({ value: { stale: true } });
    expect(JSON.stringify(compacted[2])).not.toContain('old claude');
    expect(outputOf(compacted[4])).toMatchObject({
      value: { ok: true, untrustedScreenContent: {} },
    });
    expect(outputOf(compacted[6])).toMatchObject({ type: 'json', value: { stale: true } });
    expect(outputOf(compacted[8])).toEqual(outputOf(messages[8]));
    expect(outputOf(compacted[10])).toEqual(outputOf(messages[10]));
    expect(outputOf(compacted[12])).toEqual(outputOf(messages[12]));
    // The input is never changed.
    expect(JSON.stringify(messages[2])).toContain('old claude');
    expect(compactMacToolMessages(compacted)).toBe(compacted);
  });

  it('always keeps the newest screenshot, counting its image at a fixed cost', () => {
    // A realistic screenshot: ~300k characters of base64.
    const bigShot = (id: string): ModelMessage => ({
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: id,
          toolName: 'mac_screenshot',
          output: {
            type: 'content',
            value: [
              { type: 'text', text: '{"ok":true,"untrustedScreenContent":{"app":"Claude"}}' },
              { type: 'file-data', data: 'A'.repeat(300_000), mediaType: 'image/jpeg' },
            ],
          } as never,
        },
      ],
    });
    const messages: ModelMessage[] = [
      { role: 'user', content: 'what does it say?' },
      call('1', 'mac_read', { app: 'Notes' }),
      result('1', 'mac_read', { ok: true, untrustedScreenContent: { app: 'Notes', text: 'n' } }),
      call('2', 'mac_screenshot', {}),
      bigShot('2'),
    ];
    const compacted = compactMacToolMessages(messages);
    expect(compacted).toBe(messages);
    // A second screenshot replaces the first, and the read stays.
    const more = [...messages, call('3', 'mac_screenshot', {}), bigShot('3')];
    const after = compactMacToolMessages(more);
    expect(outputOf(after[4])).toMatchObject({ type: 'json', value: { stale: true } });
    expect(outputOf(after[6])).toEqual(outputOf(more[6]));
    expect(outputOf(after[2])).toEqual(outputOf(more[2]));
  });

  it('tells apps apart by the name the Mac returned, and keeps a full read over a filtered one', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'paste what Claude suggests into Conductor' },
      // Both read "the app in front": Claude, then Conductor after a switch.
      call('1', 'mac_read', {}),
      result('1', 'mac_read', {
        ok: true,
        untrustedScreenContent: { app: 'Claude', elements: 'fix the upload test' },
      }),
      call('2', 'mac_focus', { app: 'Conductor' }),
      result('2', 'mac_focus', { ok: true }),
      call('3', 'mac_read', {}),
      result('3', 'mac_read', { ok: true, untrustedScreenContent: { app: 'Conductor' } }),
      // A filtered read of Claude doesn't replace its full read.
      call('4', 'mac_read', { app: 'Claude', query: 'Send' }),
      result('4', 'mac_read', { ok: true, untrustedScreenContent: { app: 'Claude' } }),
    ];
    expect(compactMacToolMessages(messages)).toBe(messages);

    // A newer full read of Claude replaces both earlier Claude reads.
    const more = [
      ...messages,
      call('5', 'mac_read', { app: 'claude' }),
      result('5', 'mac_read', { ok: true, untrustedScreenContent: { app: 'Claude' } }),
    ];
    const after = compactMacToolMessages(more);
    expect(outputOf(after[2])).toMatchObject({ value: { stale: true, note: /claude/ } });
    expect(outputOf(after[8])).toMatchObject({ value: { stale: true } });
    expect(outputOf(after[6])).toEqual(outputOf(more[6]));
    expect(outputOf(after[10])).toEqual(outputOf(more[10]));
  });

  it('keeps 25 steps of reads well under 60k tokens', () => {
    const messages: ModelMessage[] = [];
    const apps = ['Claude', 'Notes', 'Messages', 'Safari', 'Mail', 'Slack', 'Linear', 'Xcode'];
    for (let step = 0; step < 25; step++) {
      const id = String(step);
      messages.push(call(id, 'mac_read', { app: apps[step % apps.length] }));
      messages.push(
        result(id, 'mac_read', {
          ok: true,
          untrustedScreenContent: { truncated: true, text: 'y'.repeat(MAC_MAX_RESULT_CHARS) },
        }),
      );
    }
    const chars = JSON.stringify(compactMacToolMessages(messages)).length;
    // ~4 characters a token.
    expect(chars / 4).toBeLessThan(40_000);
  });

  it('takes the Mac tools away and asks for a report once time is short', async () => {
    let now = 0;
    const budget = new MacTurnBudget(6 * 60_000, 0, () => now);
    const inner: AiPrepareStepFunction = () => ({ activeTools: ['mac_read', 'searchMeetings'] });
    const prepare = withMacControlSteps(inner, {
      budget,
      toolNames: ['mac_read', 'searchMeetings'],
    });
    const messages: ModelMessage[] = [
      { role: 'user', content: 'do it' },
      call('1', 'mac_read', {}),
      result('1', 'mac_read', { ok: true }),
    ];
    const options = { stepNumber: 2, steps: [], messages, model: {} } as never;
    await expect(prepare(options)).resolves.toMatchObject({
      activeTools: ['mac_read', 'searchMeetings'],
    });
    now = 6 * 60_000;
    const late = (await prepare(options)) as { activeTools: string[]; messages: ModelMessage[] };
    expect(late.activeTools).toEqual(['searchMeetings']);
    expect(outputOf(late.messages[2])).toMatchObject({
      value: { turnTimeNote: expect.stringMatching(/what you did so far/) },
    });
  });
});

describe('Mac control prompt and labels', () => {
  it('routes screen questions to mac_read before any search', () => {
    const prompt = macControlPrompt(target.capability, { spoken: true, codingAgents: true });
    expect(prompt).toMatch(/mac_read first/);
    expect(prompt).toMatch(/BEFORE any meeting, knowledge or company-brain search/);
    expect(prompt).toMatch(/"Cloud"/);
    expect(prompt).toMatch(/ok: true/);
    expect(prompt).toMatch(/delegateToAgent mode "computer" is only for long/);
    expect(prompt).toMatch(/few plain sentences/);
    expect(prompt).not.toMatch(/System Settings/);
    expect(macControlPrompt({ version: 1, accessibility: false, screenRecording: false })).toMatch(
      /Accessibility .* or Screen Recording/,
    );
  });

  it('names the app in the progress line', () => {
    expect(macToolProgressLabel('mac_paste', { app: 'Conductor' })).toBe('Pasting into Conductor');
    expect(macToolProgressLabel('mac_type', { app: 'Notes' })).toBe('Typing in Notes');
    expect(macToolProgressLabel('mac_read', {})).toBe('Reading your screen');
    expect(macToolProgressLabel('browserOpen', {})).toBeNull();
  });

  it('keeps typed text and screen content out of traces', () => {
    expect(
      redactMacTracePayload({
        text: 'secret plan',
        app: 'Notes',
        untrustedScreenContent: { text: 'inbox' },
      }),
    ).toEqual({
      text: '[redacted 11 characters]',
      app: 'Notes',
      untrustedScreenContent: '[redacted screen content]',
    });
    // A held call's result, and the open, focus and Shortcut arguments.
    const redacted = JSON.stringify(
      redactMacTracePayload([
        {
          type: 'mac_action',
          pendingId: 'p1',
          title: 'Send to Ana',
          untrustedPreview: 'lunch at 1?',
          question: 'Send to Ana: "lunch at 1?"?',
          message: '"Send to Ana" needs the user\'s OK',
        },
        { app: 'Safari', url: 'https://bank.example/statement' },
        { app: 'Mail', window: 'Re: offer letter' },
        { name: 'Log my weight', input: '81 kg' },
        { app: 'Notes', query: 'salary review' },
        { app: 'Finder', path: ['File', 'Move to Trash: payroll.xlsx'] },
        { ok: false, code: 'FAILED', error: 'syntax error near "rm -rf ~/secret"' },
      ]),
    );
    for (const secret of [
      'Ana',
      'lunch',
      'bank.example',
      'offer letter',
      'Log my weight',
      '81 kg',
      'salary review',
      'payroll',
      'secret',
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain('"pendingId":"p1"');
    expect(redacted).toContain('"app":"Safari"');
  });
});
