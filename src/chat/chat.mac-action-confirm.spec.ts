jest.mock('nanoid', () => ({ nanoid: () => 'mock-nanoid' }));

import { ChatService } from './chat.service';
import type { UserContext } from './chat.types';
import { prepareMacAction } from './chat-mac-actions';
import type { MacAckOutcome } from './client-tools/mac-agents.service';
import { MAC_CONTROL_CALL_EVENT } from './client-tools/mac-control';
import { buildMacControlTools } from './mac-control-tools';
import { PENDING_ACTION_KEY_PREFIX } from './pending-action.types';
import { pendingConfirmationFrom } from './voice-turn.helpers';

/**
 * A Mac action the desktop held (NEEDS_APPROVAL) becomes a pending action,
 * voice asks for a yes, and confirm sends the same call again approved, to
 * the socket that held it. Only the user's own answer approves it, and only
 * the desktop's ok counts as done.
 */

const userContext: UserContext = {
  userId: 'user_1',
  userName: 'Sam',
  userEmail: 'sam@example.com',
  organizationId: 'org_1',
  organizationName: 'Northwind',
  role: 'admin',
  permissions: ['org:update'],
};

const target = {
  socketId: 'sock-1',
  capability: { version: 1, accessibility: true, screenRecording: true },
};

const HELD: MacAckOutcome = {
  kind: 'ack',
  response: {
    ok: false,
    error: { code: 'NEEDS_APPROVAL', message: 'Sends a message to Ana' },
    approval: { title: 'Send to Ana', preview: 'lunch at 1?' },
  },
};

type Service = Pick<ChatService, 'confirmAction' | 'executeConfirmAction'> &
  Record<string, unknown>;

function setup() {
  const values = new Map<string, unknown>();
  const redis = {
    isAvailable: jest.fn().mockReturnValue(true),
    getJSON: jest.fn(async (key: string) => values.get(key) ?? null),
    setJSON: jest.fn(async (key: string, value: unknown) => {
      values.set(key, value);
    }),
    setIfNotExists: jest.fn(async (key: string, value: string) => {
      if (values.has(key)) return false;
      values.set(key, value);
      return true;
    }),
    del: jest.fn(async (key: string) => {
      values.delete(key);
    }),
    deleteIfValue: jest.fn(async (key: string, expected: string) => {
      if (values.get(key) !== expected) return false;
      values.delete(key);
      return true;
    }),
    incr: jest.fn().mockResolvedValue(1),
    expire: jest.fn().mockResolvedValue(undefined),
    ttl: jest.fn().mockResolvedValue(60),
  };
  const macAgents = {
    macControl: jest.fn().mockResolvedValue(target),
    macControlSocketLive: jest.fn().mockResolvedValue(true),
    emitWithAck: jest.fn<Promise<MacAckOutcome>, [string, string, unknown, number, AbortSignal?]>(),
  };
  const service = Object.create(ChatService.prototype) as Service;
  Object.assign(service, {
    redis,
    macAgents,
    logger: { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), log: jest.fn() },
    resolveOrganizationToolSettings: jest.fn().mockResolvedValue({
      hasVercelConnected: false,
      hasPosthogConnected: false,
      hasNotionConnected: false,
      hasInsightsFeature: true,
      hasVercelBillingAccess: false,
    }),
    gatewayMemory: { recordTrustOutcome: jest.fn().mockResolvedValue(undefined) },
  });
  const tools = buildMacControlTools({
    userContext,
    macAgents,
    target,
    holdForApproval: (held) => prepareMacAction(service as never, userContext, held),
  });
  return { service, macAgents, values, tools };
}

async function holdOne(ctx: ReturnType<typeof setup>) {
  ctx.macAgents.emitWithAck.mockResolvedValueOnce(HELD);
  const result = (await ctx.tools.mac_paste.execute({
    text: 'lunch at 1?',
    app: 'Messages',
    submit: true,
  })) as Record<string, unknown>;
  return result;
}

describe('Mac actions held for the user', () => {
  it('becomes a pending confirmation the voice turn asks about', async () => {
    const ctx = setup();
    const result = await holdOne(ctx);
    expect(result).toMatchObject({
      type: 'mac_action',
      ok: false,
      requiresConfirmation: true,
      title: 'Send to Ana',
      question: 'Send to Ana: "lunch at 1?"?',
    });
    expect(pendingConfirmationFrom({ name: 'mac_paste', result })).toEqual({
      pendingId: result.pendingId,
      kind: 'mac_action',
      title: 'Send to Ana',
      preview: 'lunch at 1?',
      previewUntrusted: true,
    });
    expect(ctx.values.get(`${PENDING_ACTION_KEY_PREFIX}${String(result.pendingId)}`)).toMatchObject(
      {
        action: 'mac_action',
        payload: { tool: 'mac_paste', socketId: 'sock-1', preview: 'lunch at 1?' },
      },
    );
  });

  it('on yes, re-sends the same call approved and reports the real outcome', async () => {
    const ctx = setup();
    const held = await holdOne(ctx);
    const first = ctx.macAgents.emitWithAck.mock.calls[0][2] as { callId: string };
    ctx.macAgents.emitWithAck.mockResolvedValueOnce({
      kind: 'ack',
      response: { ok: true, result: {} },
    });

    const confirmed = await ctx.service.confirmAction(userContext, String(held.pendingId), true);

    expect(ctx.macAgents.emitWithAck).toHaveBeenCalledTimes(2);
    const [socketId, event, payload] = ctx.macAgents.emitWithAck.mock.calls[1];
    expect(socketId).toBe('sock-1');
    expect(event).toBe(MAC_CONTROL_CALL_EVENT);
    expect(payload).toEqual({
      callId: first.callId,
      tool: 'mac_paste',
      args: { text: 'lunch at 1?', app: 'Messages', submit: true },
      approved: true,
    });
    expect(confirmed).toMatchObject({
      type: 'mac_action_executed',
      success: true,
      message: 'Done: Send to Ana.',
      continuation: { state: 'succeeded' },
    });
  });

  it('on no, sends nothing', async () => {
    const ctx = setup();
    const held = await holdOne(ctx);
    const result = await ctx.service.confirmAction(userContext, String(held.pendingId), false);
    expect(ctx.macAgents.emitWithAck).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ type: 'task_cancelled', continuation: { state: 'cancelled' } });
  });

  it('says what went wrong when the Mac refuses after the yes', async () => {
    const ctx = setup();
    const held = await holdOne(ctx);
    ctx.macAgents.emitWithAck.mockResolvedValueOnce({
      kind: 'ack',
      response: { ok: false, error: { code: 'APP_NOT_FOUND', message: 'Messages is not open' } },
    });
    const result = await ctx.service.confirmAction(userContext, String(held.pendingId), true);
    expect(result).toMatchObject({
      type: 'mac_action_executed',
      success: false,
      continuation: { state: 'failed', retryable: false },
    });
    expect(String(result.message)).toMatch(/Messages is not open/);
  });

  it('never says done when the Mac does not answer in time', async () => {
    const ctx = setup();
    const held = await holdOne(ctx);
    ctx.macAgents.emitWithAck.mockResolvedValueOnce({ kind: 'timeout' });
    const result = await ctx.service.confirmAction(userContext, String(held.pendingId), true);
    expect(result).toMatchObject({
      outcomeUncertain: true,
      continuation: { state: 'failed' },
    });
    expect(result).not.toMatchObject({ success: true });
  });

  it('refuses when the Mac that held it disconnected, and never sends to another Mac', async () => {
    const ctx = setup();
    const held = await holdOne(ctx);
    ctx.macAgents.macControlSocketLive.mockResolvedValue(false);
    // Another desktop of the user's is online; it must not get the call.
    ctx.macAgents.macControl.mockResolvedValue({ ...target, socketId: 'sock-2' });
    const result = await ctx.service.confirmAction(userContext, String(held.pendingId), true);
    expect(ctx.macAgents.macControlSocketLive).toHaveBeenCalledWith('user_1', 'sock-1');
    expect(result).toMatchObject({
      success: false,
      continuation: { state: 'failed', retryable: false },
    });
    expect(String(result.error)).toMatch(/Your Mac disconnected, so nothing was done/);
    expect(ctx.macAgents.emitWithAck).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['TARGET_CHANGED', /window changed/],
    ['NOT_HELD', /no longer had/],
  ])('reports %s after the yes as not done', async (code, text) => {
    const ctx = setup();
    const held = await holdOne(ctx);
    ctx.macAgents.emitWithAck.mockResolvedValueOnce({
      kind: 'ack',
      response: { ok: false, error: { code, message: 'x' } },
    });
    const result = await ctx.service.confirmAction(userContext, String(held.pendingId), true);
    expect(result).toMatchObject({
      success: false,
      notDone: true,
      continuation: { state: 'failed', retryable: false },
    });
    expect(String(result.error)).toMatch(text);
    expect(result).not.toHaveProperty('outcomeUncertain');
  });

  it('never lets the model turn it down either', async () => {
    const ctx = setup();
    const held = await holdOne(ctx);
    const refused = await ctx.service.executeConfirmAction(userContext, {
      pendingId: String(held.pendingId),
      confirmed: false,
      source: 'model',
    });
    expect(refused).toMatchObject({ success: false, notConfirmed: true });
    expect(String(refused.error)).toMatch(/Only the user can turn this down/);
    // Still waiting for the user, whose no is final.
    expect(ctx.values.has(`${PENDING_ACTION_KEY_PREFIX}${String(held.pendingId)}`)).toBe(true);
    await expect(
      ctx.service.confirmAction(userContext, String(held.pendingId), false),
    ).resolves.toMatchObject({ type: 'task_cancelled' });
    expect(ctx.macAgents.emitWithAck).toHaveBeenCalledTimes(1);
  });

  it('never lets the model approve it, in this turn or a later one', async () => {
    const ctx = setup();
    const held = await holdOne(ctx);
    const pendingId = ` ${String(held.pendingId)}\n`;
    const refused = await ctx.service.executeConfirmAction(userContext, {
      pendingId,
      confirmed: true,
      source: 'model',
    });
    expect(refused).toMatchObject({ success: false, notConfirmed: true });
    expect(ctx.macAgents.emitWithAck).toHaveBeenCalledTimes(1);
    // Still there for the user's own yes.
    ctx.macAgents.emitWithAck.mockResolvedValueOnce({
      kind: 'ack',
      response: { ok: true, result: {} },
    });
    await expect(ctx.service.confirmAction(userContext, pendingId, true)).resolves.toMatchObject({
      success: true,
    });
  });
});
