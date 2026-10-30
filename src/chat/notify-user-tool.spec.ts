import type { FlowMessageOutcome, InboxNotificationResponse } from '../common/clients/inbox.client';
import {
  NOTIFY_USER_DESCRIPTION,
  buildNotifyUserPromptSection,
  createNotifyUserGuard,
  executeNotifyUser,
  isAllowedActionUrl,
  offersNotifyUser,
  notifyUserInputSchema,
  resetNotifyUserRepeatsForTest,
  validateNotifyUserArgs,
} from './notify-user-tool';

const owner = { userId: 'user_1', organizationId: 'org_1' };

const notification: InboxNotificationResponse = {
  id: 'notif_1',
  title: 'Q3 churn report is ready',
  description: 'Churn is up 2 points.',
  type: 'AGENT_MESSAGE',
  sourceType: 'AGENT',
  sourceId: 'flow',
  actionUrl: '/chat/conv_1',
  read: false,
  createdAt: '2026-10-30T10:00:00.000Z',
  metadata: { agent: { id: 'flow', label: 'Flow' }, priority: 'normal' },
};

const makeDeps = (outcome: FlowMessageOutcome = { status: 'created', notification }) => ({
  inboxClient: {
    isAvailable: jest.fn().mockReturnValue(true),
    notifyUserAsFlow: jest.fn().mockResolvedValue(outcome),
  },
  websocket: { emitInboxNotification: jest.fn() },
});

describe('validateNotifyUserArgs', () => {
  it('trims the title and defaults priority to normal', () => {
    expect(validateNotifyUserArgs({ title: '  Report ready  ' })).toEqual({
      ok: true,
      input: { title: 'Report ready', description: undefined, actionUrl: undefined, priority: 'normal' },
    });
  });

  it('keeps high priority, body and an allowed actionUrl', () => {
    expect(
      validateNotifyUserArgs({
        title: 'Need your OK',
        body: ' Approve the invoice. ',
        actionUrl: '/chat/conv_1',
        priority: 'high',
      }),
    ).toEqual({
      ok: true,
      input: {
        title: 'Need your OK',
        description: 'Approve the invoice.',
        actionUrl: '/chat/conv_1',
        priority: 'high',
      },
    });
  });

  it.each([
    [{}, 'title is required.'],
    [{ title: '   ' }, 'title is required.'],
    [{ title: 'x'.repeat(121) }, 'title must be at most 120 characters.'],
    [{ title: 'ok', body: 'x'.repeat(2001) }, 'body must be at most 2000 characters.'],
    [{ title: 'ok', priority: 'urgent' }, 'priority must be normal or high.'],
  ])('rejects %j', (args, error) => {
    expect(validateNotifyUserArgs(args)).toEqual({ ok: false, error });
  });

  it('accepts a 120-character title and a 2000-character body', () => {
    expect(validateNotifyUserArgs({ title: 'x'.repeat(120), body: 'y'.repeat(2000) }).ok).toBe(
      true,
    );
  });

  it('rejects an actionUrl outside the allow-list', () => {
    const result = validateNotifyUserArgs({ title: 'ok', actionUrl: 'javascript:alert(1)' });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain('actionUrl');
  });
});

describe('isAllowedActionUrl', () => {
  it.each([
    '/',
    '/home',
    '/meetings',
    '/meetings/mtg_123',
    '/settings',
    '/dictation',
    '/inbox',
    '/activity',
    '/activity/jobs',
    '/activity/inbox',
    '/activity/scheduled',
    '/chat/conv_1',
    '/schedules',
    '/schedules/sch-1',
    `/chat/${'a'.repeat(128)}`,
    'collabute://open',
    'collabute-dev://open',
  ])('allows %s', (url) => {
    expect(isAllowedActionUrl(url)).toBe(true);
  });

  it.each([
    '/admin',
    '/chat',
    '/meetings/../settings',
    '/activity/other',
    '//evil.example.com',
    '/settings?x=1',
    'collabute://settings',
    'collabute-dev://settings',
    'collabute://open/',
    `/chat/${'a'.repeat(129)}`,
    `/meetings/${'m'.repeat(129)}`,
    '/home/x',
    'https://example.com/report?id=1',
    'https://app.collabute.com/chat/1',
    'https://collabute.com',
    'http://example.com',
    'https://user:pass@example.com',
    'https://user@example.com',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'https://exa mple.com',
    'example.com',
  ])('rejects %s', (url) => {
    expect(isAllowedActionUrl(url)).toBe(false);
  });

  it('tells the model web links are refused', () => {
    expect(validateNotifyUserArgs({ title: 'ok', actionUrl: 'https://evil.example' })).toEqual({
      ok: false,
      error: expect.stringContaining('Web links are not allowed'),
    });
    expect(notifyUserInputSchema.shape.actionUrl.description).toContain('Web links are not allowed');
    expect(notifyUserInputSchema.shape.actionUrl.description).not.toContain('https://');
  });
});

describe('executeNotifyUser', () => {
  it('creates the item for the run owner with the gateway contract and pushes it live', async () => {
    const deps = makeDeps();

    const result = await executeNotifyUser(
      { title: 'Q3 churn report is ready', body: 'Churn is up 2 points.', actionUrl: '/chat/conv_1' },
      owner,
      deps,
    );

    expect(deps.inboxClient.notifyUserAsFlow).toHaveBeenCalledWith({
      userId: 'user_1',
      organizationId: 'org_1',
      title: 'Q3 churn report is ready',
      description: 'Churn is up 2 points.',
      actionUrl: '/chat/conv_1',
      priority: 'normal',
    });
    expect(deps.websocket.emitInboxNotification).toHaveBeenCalledWith('user_1', notification);
    expect(result).toEqual({
      success: true,
      status: 'sent',
      delivered: true,
      notificationId: 'notif_1',
      message: 'Sent to their inbox.',
    });
  });

  it('ignores a userId or organizationId in the tool input', async () => {
    const deps = makeDeps();

    await executeNotifyUser(
      { title: 'Hi', userId: 'someone_else', organizationId: 'other_org', recipient: 'x' },
      owner,
      deps,
    );

    expect(deps.inboxClient.notifyUserAsFlow).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user_1', organizationId: 'org_1' }),
    );
    expect(deps.inboxClient.notifyUserAsFlow.mock.calls[0][0]).not.toHaveProperty('recipient');
    expect(deps.websocket.emitInboxNotification).toHaveBeenCalledWith('user_1', expect.anything());
  });

  it('tells Flow when the user turned agent messages off, without pushing', async () => {
    const deps = makeDeps({ status: 'skipped', reason: 'delivery_mode_off' });

    const result = await executeNotifyUser({ title: 'Hi' }, owner, deps);

    expect(deps.websocket.emitInboxNotification).not.toHaveBeenCalled();
    expect(result).toEqual(
      expect.objectContaining({
        success: false,
        status: 'skipped',
        delivered: false,
        reason: 'delivery_mode_off',
      }),
    );
    expect(result).not.toHaveProperty('error');
    expect('message' in result && result.message).toContain('turned off messages from agents');
    expect('message' in result && result.message).toContain('Do not retry');
  });

  it('says the inbox could not find the user, not that messages are off', async () => {
    const deps = makeDeps({ status: 'skipped', reason: 'referenced_user_or_org_not_found' });

    const result = await executeNotifyUser({ title: 'Hi' }, owner, deps);

    const message = 'message' in result ? result.message : '';
    expect(message).toContain("couldn't find this user or organization");
    expect(message).not.toContain('turned off');
    expect(message).toContain('Do not retry');
  });

  it('names an unknown skip reason', async () => {
    const deps = makeDeps({ status: 'skipped', reason: 'something_new' });

    const result = await executeNotifyUser({ title: 'Hi' }, owner, deps);

    expect('message' in result && result.message).toContain('(something_new)');
  });

  it('reports a queued item as delivered, without pushing', async () => {
    const deps = makeDeps({ status: 'queued' });

    const result = await executeNotifyUser({ title: 'Hi' }, owner, deps);

    expect(deps.websocket.emitInboxNotification).not.toHaveBeenCalled();
    expect(result).toEqual(
      expect.objectContaining({ success: true, status: 'queued', delivered: true }),
    );
  });

  it('reports a gateway rejection, without pushing', async () => {
    const deps = makeDeps({ status: 'failed', maybeSent: false });

    const result = await executeNotifyUser({ title: 'Hi' }, owner, deps);

    expect(deps.websocket.emitInboxNotification).not.toHaveBeenCalled();
    expect(result).toEqual(
      expect.objectContaining({ success: false, status: 'failed', delivered: false }),
    );
    const error = 'error' in result ? result.error : '';
    expect(error).toContain('Nothing was sent');
    expect(error).toContain("Don't retry; mention it in your answer");
  });

  it('says a timed-out send may have gone through and must not be retried', async () => {
    const deps = makeDeps({ status: 'failed', maybeSent: true });

    const result = await executeNotifyUser({ title: 'Hi' }, owner, deps);

    expect(result).toEqual(
      expect.objectContaining({ success: false, status: 'failed', delivered: false }),
    );
    const error = 'error' in result ? result.error : '';
    expect(error).toContain('may have been sent');
    expect(error).not.toContain('Nothing was sent');
    expect(error).toContain("Don't retry; mention it in your answer");
  });

  it('does not call the gateway for invalid input', async () => {
    const deps = makeDeps();

    const result = await executeNotifyUser(
      { title: 'Hi', actionUrl: 'https://example.com/login' },
      owner,
      deps,
    );

    expect(deps.inboxClient.notifyUserAsFlow).not.toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({ success: false, status: 'invalid' }));
  });

  it('does not call the gateway when the inbox is not configured', async () => {
    const deps = makeDeps();
    deps.inboxClient.isAvailable.mockReturnValue(false);

    const result = await executeNotifyUser({ title: 'Hi' }, owner, deps);

    expect(deps.inboxClient.notifyUserAsFlow).not.toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({ success: false, status: 'failed' }));
  });

  it('works without a websocket', async () => {
    const deps = makeDeps();

    const result = await executeNotifyUser({ title: 'Hi' }, owner, {
      inboxClient: deps.inboxClient,
    });

    expect(result).toEqual(expect.objectContaining({ status: 'sent' }));
  });
});

describe('offersNotifyUser', () => {
  it('offers it to background jobs and scheduled runs', () => {
    expect(offersNotifyUser({ backgroundJobId: 'job_1' })).toBe(true);
    expect(offersNotifyUser({ unattended: true })).toBe(true);
    expect(offersNotifyUser({ unattended: true, scheduledRun: { inboxDelivery: true } })).toBe(
      true,
    );
  });

  it('does not offer it to a scheduled run whose inbox delivery is off', () => {
    expect(offersNotifyUser({ unattended: true, scheduledRun: { inboxDelivery: false } })).toBe(
      false,
    );
  });

  it('does not offer it to an admin replay', () => {
    expect(offersNotifyUser({ replayOfRunId: 'run_1' })).toBe(false);
    expect(offersNotifyUser({ backgroundJobId: 'job_1', replayOfRunId: 'run_1' })).toBe(false);
  });

  it('never offers it to a live chat or a voice turn', () => {
    expect(offersNotifyUser({})).toBe(false);
  });
});

describe('createNotifyUserGuard', () => {
  /** A fake Redis that guards on different instances can share. */
  const makeStore = (available = true) => {
    const data = new Map<string, string>();
    return {
      data,
      isAvailable: jest.fn().mockReturnValue(available),
      get: jest.fn(async (key: string) => data.get(key) ?? null),
      set: jest.fn(async (key: string, value: string) => {
        data.set(key, value);
      }),
      incr: jest.fn(async (key: string) => {
        const next = Number(data.get(key) ?? 0) + 1;
        data.set(key, String(next));
        return next;
      }),
      decr: jest.fn(async (key: string) => {
        const next = Number(data.get(key) ?? 0) - 1;
        data.set(key, String(next));
        return next;
      }),
      expire: jest.fn().mockResolvedValue(undefined),
    };
  };

  beforeEach(() => resetNotifyUserRepeatsForTest());

  it('sends at most 2 per run, with a clear error after that', async () => {
    const deps = makeDeps();
    const guard = createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1' });

    const results = [];
    for (const title of ['One', 'Two', 'Three']) {
      results.push(await executeNotifyUser({ title }, owner, { ...deps, guard }));
    }

    expect(deps.inboxClient.notifyUserAsFlow).toHaveBeenCalledTimes(2);
    expect(results[2]).toEqual({
      success: false,
      status: 'limited',
      delivered: false,
      error: expect.stringContaining('at most 2 inbox messages'),
    });
  });

  it("caps the whole run in Redis across a job's rounds and retries", async () => {
    const store = makeStore();
    const deps = makeDeps();
    // Each round (and each Inngest retry) builds a fresh guard for the same job.
    const round1 = createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1', store });
    const round2 = createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1', store });

    await executeNotifyUser({ title: 'One' }, owner, { ...deps, guard: round1 });
    await executeNotifyUser({ title: 'Two' }, owner, { ...deps, guard: round2 });
    const third = await executeNotifyUser({ title: 'Three' }, owner, { ...deps, guard: round2 });
    const fourth = await executeNotifyUser({ title: 'Four' }, owner, {
      ...deps,
      guard: createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1', store }),
    });

    expect(deps.inboxClient.notifyUserAsFlow).toHaveBeenCalledTimes(2);
    expect(third).toEqual(expect.objectContaining({ status: 'limited' }));
    expect(fourth).toEqual(expect.objectContaining({ status: 'limited' }));
    expect(store.data.get('notify_user:count:job:j1')).toBe('2');
    expect(store.expire).toHaveBeenCalledWith('notify_user:count:job:j1', 86400);
  });

  it('keeps separate counts for separate runs', async () => {
    const store = makeStore();
    const deps = makeDeps();
    for (const title of ['One', 'Two']) {
      await executeNotifyUser({ title }, owner, {
        ...deps,
        guard: createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1', store }),
      });
    }

    const otherRun = await executeNotifyUser({ title: 'One' }, owner, {
      ...deps,
      guard: createNotifyUserGuard({ userId: 'user_1', runKey: 'schedule:schedule_run_r1', store }),
    });

    expect(otherRun).toEqual(expect.objectContaining({ status: 'sent' }));
  });

  it("frees the run's Redis slot when the gateway refuses the send", async () => {
    const store = makeStore();
    const deps = makeDeps({ status: 'failed', maybeSent: false });
    const first = createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1', store });
    await executeNotifyUser({ title: 'One' }, owner, { ...deps, guard: first });
    await executeNotifyUser({ title: 'Two' }, owner, { ...deps, guard: first });
    expect(store.data.get('notify_user:count:job:j1')).toBe('0');

    deps.inboxClient.notifyUserAsFlow.mockResolvedValue({ status: 'created', notification });
    const second = createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1', store });
    const sent = await executeNotifyUser({ title: 'Three' }, owner, { ...deps, guard: second });

    expect(sent).toEqual(expect.objectContaining({ status: 'sent' }));
    expect(store.data.get('notify_user:count:job:j1')).toBe('1');
  });

  it('falls back to its own count when Redis fails mid-run', async () => {
    const store = makeStore();
    store.incr.mockRejectedValue(new Error('Redis INCR timed out'));
    const deps = makeDeps();
    const guard = createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1', store });

    const results = [];
    for (const title of ['One', 'Two', 'Three']) {
      results.push(await executeNotifyUser({ title }, owner, { ...deps, guard }));
    }

    expect(results.map((r) => r.status)).toEqual(['sent', 'sent', 'limited']);
  });

  it('does not count sends that were not delivered toward the cap', async () => {
    const deps = makeDeps({ status: 'failed', maybeSent: false });
    const guard = createNotifyUserGuard({ userId: 'user_1' });

    await executeNotifyUser({ title: 'One' }, owner, { ...deps, guard });
    await executeNotifyUser({ title: 'Two' }, owner, { ...deps, guard });
    deps.inboxClient.notifyUserAsFlow.mockResolvedValue({ status: 'created', notification });
    const third = await executeNotifyUser({ title: 'Three' }, owner, { ...deps, guard });

    expect(third).toEqual(expect.objectContaining({ status: 'sent' }));
  });

  it('skips a message the same run already sent when it is retried, via Redis', async () => {
    const store = makeStore();
    const deps = makeDeps();
    const first = createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1', store });
    await executeNotifyUser({ title: 'Report ready', body: 'Churn is up.' }, owner, {
      ...deps,
      guard: first,
    });
    resetNotifyUserRepeatsForTest();

    // An Inngest retry runs the job again with a fresh guard.
    const retry = createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1', store });
    const result = await executeNotifyUser({ title: 'report ready', body: 'Churn is up.' }, owner, {
      ...deps,
      guard: retry,
    });

    expect(deps.inboxClient.notifyUserAsFlow).toHaveBeenCalledTimes(1);
    expect(result).toEqual(expect.objectContaining({ status: 'duplicate', delivered: false }));
    expect(store.set).toHaveBeenCalledWith(
      expect.stringMatching(/^notify_user:sent:user_1:job:j1:[0-9a-f]{32}$/),
      '1',
      86400,
    );
  });

  it('sends a message with the same title but a different body', async () => {
    const store = makeStore();
    const deps = makeDeps();
    const guard = createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1', store });

    await executeNotifyUser({ title: 'Need your input', body: 'Which Acme contact?' }, owner, {
      ...deps,
      guard,
    });
    const second = await executeNotifyUser(
      { title: 'Need your input', body: 'Which invoice date?' },
      owner,
      { ...deps, guard: createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1', store }) },
    );

    expect(second).toEqual(expect.objectContaining({ status: 'sent' }));
    expect(deps.inboxClient.notifyUserAsFlow).toHaveBeenCalledTimes(2);
  });

  it('falls back to memory when Redis is down', async () => {
    const store = makeStore(false);
    const deps = makeDeps();
    await executeNotifyUser({ title: 'Report ready' }, owner, {
      ...deps,
      guard: createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1', store }),
    });

    const result = await executeNotifyUser({ title: 'Report ready' }, owner, {
      ...deps,
      guard: createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1', store }),
    });

    expect(result).toEqual(expect.objectContaining({ status: 'duplicate' }));
    expect(store.set).not.toHaveBeenCalled();
    expect(store.incr).not.toHaveBeenCalled();
  });

  it('sends the same message again for another run, or after the gateway refused it', async () => {
    const deps = makeDeps({ status: 'failed', maybeSent: false });
    const guard = createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1' });
    await executeNotifyUser({ title: 'Report ready' }, owner, { ...deps, guard });
    deps.inboxClient.notifyUserAsFlow.mockResolvedValue({ status: 'created', notification });

    const retried = await executeNotifyUser({ title: 'Report ready' }, owner, { ...deps, guard });
    const otherRun = await executeNotifyUser({ title: 'Report ready' }, owner, {
      ...deps,
      guard: createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j2' }),
    });

    expect(retried).toEqual(expect.objectContaining({ status: 'sent' }));
    expect(otherRun).toEqual(expect.objectContaining({ status: 'sent' }));
  });

  it('does not post a second copy after a timeout, and keeps the slot used', async () => {
    const store = makeStore();
    const deps = makeDeps({ status: 'failed', maybeSent: true });
    const guard = createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1', store });
    await executeNotifyUser({ title: 'Report ready' }, owner, { ...deps, guard });
    deps.inboxClient.notifyUserAsFlow.mockResolvedValue({ status: 'created', notification });

    const sameRound = await executeNotifyUser({ title: 'Report ready' }, owner, { ...deps, guard });
    resetNotifyUserRepeatsForTest();
    const retry = await executeNotifyUser({ title: 'Report ready' }, owner, {
      ...deps,
      guard: createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1', store }),
    });

    expect(deps.inboxClient.notifyUserAsFlow).toHaveBeenCalledTimes(1);
    expect(sameRound).toEqual(expect.objectContaining({ status: 'duplicate' }));
    expect(retry).toEqual(expect.objectContaining({ status: 'duplicate' }));
    expect(store.data.get('notify_user:count:job:j1')).toBe('1');
  });

  it('treats a thrown send as possibly delivered', async () => {
    const deps = makeDeps();
    deps.inboxClient.notifyUserAsFlow.mockRejectedValueOnce(new Error('socket hang up'));
    const guard = createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1' });

    await expect(
      executeNotifyUser({ title: 'Report ready' }, owner, { ...deps, guard }),
    ).rejects.toThrow('socket hang up');
    const again = await executeNotifyUser({ title: 'Report ready' }, owner, { ...deps, guard });

    expect(again).toEqual(expect.objectContaining({ status: 'duplicate' }));
  });

  it('sends one of two parallel calls with the same message', async () => {
    const deps = makeDeps();
    const guard = createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1' });

    const results = await Promise.all([
      executeNotifyUser({ title: 'Done' }, owner, { ...deps, guard }),
      executeNotifyUser({ title: 'Done' }, owner, { ...deps, guard }),
    ]);

    expect(deps.inboxClient.notifyUserAsFlow).toHaveBeenCalledTimes(1);
    expect(results.map((r) => r.status).sort()).toEqual(['duplicate', 'sent']);
  });

  it('checks the rate limit only for valid, new messages under the cap', async () => {
    const deps = makeDeps();
    const rateLimit = jest.fn().mockResolvedValue({ allowed: true });
    const guard = createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1', rateLimit });

    await executeNotifyUser({ title: '' }, owner, { ...deps, guard });
    await executeNotifyUser({ title: 'ok', actionUrl: 'https://evil.example' }, owner, {
      ...deps,
      guard,
    });
    expect(rateLimit).not.toHaveBeenCalled();

    await executeNotifyUser({ title: 'One' }, owner, { ...deps, guard });
    await executeNotifyUser({ title: 'One' }, owner, { ...deps, guard });
    expect(rateLimit).toHaveBeenCalledTimes(1);
  });

  it('reports a rate limit without sending or using up the run cap', async () => {
    const store = makeStore();
    const deps = makeDeps();
    const rateLimit = jest
      .fn()
      .mockResolvedValueOnce({ allowed: false, retryAfterMs: 60_000 })
      .mockResolvedValue({ allowed: true });
    const guard = createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1', store, rateLimit });

    const limited = await executeNotifyUser({ title: 'One' }, owner, { ...deps, guard });
    await executeNotifyUser({ title: 'Two' }, owner, { ...deps, guard });
    const third = await executeNotifyUser({ title: 'Three' }, owner, { ...deps, guard });

    expect(limited).toEqual(
      expect.objectContaining({ status: 'rate_limited', rateLimited: true, retryAfterMs: 60_000 }),
    );
    expect(third).toEqual(expect.objectContaining({ status: 'sent' }));
    expect(deps.inboxClient.notifyUserAsFlow).toHaveBeenCalledTimes(2);
    expect(store.data.get('notify_user:count:job:j1')).toBe('2');
  });

  it('sends anyway when the rate limiter throws, and leaks no slot', async () => {
    const store = makeStore();
    const deps = makeDeps();
    const rateLimit = jest
      .fn()
      .mockRejectedValueOnce(new Error('Redis INCR timed out'))
      .mockResolvedValue({ allowed: true });
    const guard = createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1', store, rateLimit });

    const first = await executeNotifyUser({ title: 'One' }, owner, { ...deps, guard });
    const second = await executeNotifyUser({ title: 'Two' }, owner, { ...deps, guard });

    expect(first).toEqual(expect.objectContaining({ status: 'sent' }));
    expect(second).toEqual(expect.objectContaining({ status: 'sent' }));
    expect(deps.inboxClient.notifyUserAsFlow).toHaveBeenCalledTimes(2);
  });

  it('frees the slot and the title when a check throws after reserving', async () => {
    const store = makeStore();
    // Redis vanishing between the repeat check and the run count.
    store.isAvailable.mockReturnValueOnce(true).mockImplementationOnce(() => {
      throw new Error('Redis client gone');
    });
    const deps = makeDeps();
    const guard = createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1', store });

    await expect(executeNotifyUser({ title: 'One' }, owner, { ...deps, guard })).rejects.toThrow(
      'Redis client gone',
    );
    store.isAvailable.mockReturnValue(true);
    const results = [];
    for (const title of ['One', 'Two']) {
      results.push(await executeNotifyUser({ title }, owner, { ...deps, guard }));
    }

    expect(results.map((r) => r.status)).toEqual(['sent', 'sent']);
  });
});

describe('buildNotifyUserPromptSection', () => {
  it('says when to use it and to keep titles short', () => {
    const section = buildNotifyUserPromptSection({ run: 'job' });
    expect(section).toContain('finished');
    expect(section).toContain('blocked');
    expect(section).toContain('need their input');
    expect(section).toContain('Never use it for progress updates');
    expect(section).toContain('short and specific');
    expect(section).not.toContain('asked to be pinged');
  });

  it.each(['job', 'scheduled'] as const)(
    'tells a %s run it sends now and timed reminders go through the schedule tool',
    (run) => {
      const section = buildNotifyUserPromptSection({ run });
      expect(section).toContain('sent immediately');
      expect(section).toContain("can't wait for a time or an event");
      expect(section).toContain('prepareCreateSchedule');
      expect(section).toContain('web links are refused');
    },
  );

  it('tells background jobs not to repeat the result', () => {
    expect(buildNotifyUserPromptSection({ run: 'job' })).toContain('not to repeat the result');
  });

  it('tells scheduled runs their answer is the reminder or report', () => {
    const section = buildNotifyUserPromptSection({ run: 'scheduled' });
    expect(section).toContain('your final answer is the reminder or report');
    expect(section).toContain('Do not call notifyUser for it');
    expect(section).toContain('only when you are blocked or need their input');
  });

  it('describes the tool as immediate, with no web links', () => {
    expect(NOTIFY_USER_DESCRIPTION).toContain('sent immediately');
    expect(NOTIFY_USER_DESCRIPTION).toContain('prepareCreateSchedule');
  });
});
