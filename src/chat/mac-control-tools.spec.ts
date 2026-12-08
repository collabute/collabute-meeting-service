import type { ToolDefinition } from '../ai/vercel-ai.service';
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
  macControlPrompt,
  macScreenshotModelContent,
  macToolProgressLabel,
  redactMacTracePayload,
} from './mac-control-tools';
import { PENDING_ACTION_KEY_PREFIX } from './pending-action.types';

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
  const emitWithAck = jest.fn<Promise<MacAckOutcome>, [string, string, unknown, number]>();
  for (const outcome of outcomes) emitWithAck.mockResolvedValueOnce(outcome);
  return { macControl: jest.fn().mockResolvedValue(target), emitWithAck };
}

function toolsWith(mac: ReturnType<typeof fakeMac>, hold = jest.fn()) {
  return buildMacControlTools({
    userContext: user,
    macAgents: mac,
    target,
    holdForApproval: hold,
  });
}

const run = (tools: Record<string, ToolDefinition>, name: string, args: unknown) =>
  tools[name].execute(args) as Promise<Record<string, unknown>>;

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
        approval: { title: 'Send "lunch at 1?" to Ana' },
      },
    });
    const hold = jest.fn().mockResolvedValue({ type: 'mac_action', requiresConfirmation: true });
    const result = await run(toolsWith(mac, hold), 'mac_key', { keys: 'return', app: 'Messages' });
    const sent = mac.emitWithAck.mock.calls[0][2] as { callId: string };
    expect(hold).toHaveBeenCalledWith({
      callId: sent.callId,
      tool: 'mac_key',
      args: { keys: 'return', app: 'Messages' },
      title: 'Send "lunch at 1?" to Ana',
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
    expect(macScreenshotModelContent({ screenshotId: 'gone' })).toBeNull();
  });

  it('rejects a screenshot ack without an image', async () => {
    const mac = fakeMac({ kind: 'ack', response: { ok: true, result: { width: 10 } } });
    await expect(run(toolsWith(mac), 'mac_screenshot', {})).resolves.toMatchObject({
      ok: false,
      code: 'FAILED',
    });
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
        tool: 'mac_paste',
        args: { text: 'hi', app: 'Messages', submit: true },
      },
    });
  });

  it('re-sends the same call approved on yes, and reports only what the ack says', async () => {
    const mac = fakeMac(
      { kind: 'ack', response: { ok: true, result: {} } },
      { kind: 'ack', response: { ok: false, error: { code: 'FAILED', message: 'Messages quit' } } },
    );
    const payload = {
      callId: 'call-1',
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
    expect(failed).toMatchObject({ success: false });
    expect(String(failed.error)).toMatch(/Messages quit/);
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
  });
});
