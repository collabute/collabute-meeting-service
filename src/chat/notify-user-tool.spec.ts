import type { FlowMessageOutcome, InboxNotificationResponse } from '../common/clients/inbox.client';
import {
  NOTIFY_USER_DESCRIPTION,
  buildNotifyUserPromptSection,
  createNotifyUserGuard,
  executeNotifyUser,
  isAllowedActionUrl,
  isNotifyMeRequest,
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

  it('reports a gateway failure, without pushing', async () => {
    const deps = makeDeps({ status: 'failed' });

    const result = await executeNotifyUser({ title: 'Hi' }, owner, deps);

    expect(deps.websocket.emitInboxNotification).not.toHaveBeenCalled();
    expect(result).toEqual(
      expect.objectContaining({ success: false, status: 'failed', delivered: false }),
    );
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

describe('notifyUser routing', () => {
  it.each([
    "ping me when you're done",
    'Research our top 3 competitors and ping me when you are done',
    'remind me in the inbox to review the Acme contract',
    'leave a note in my inbox about the pricing call',
    'let me know when you are done',
    "tell me once it's ready",
    'notify me once you finish the report',
    'Draft the QBR deck and message me when you’re finished',
    'Summarize every meeting from this week and ping me when you are done',
  ])('offers notifyUser for "%s"', (message) => {
    expect(isNotifyMeRequest(message)).toBe(true);
    expect(offersNotifyUser({ message, unattended: false })).toBe(true);
  });

  it.each([
    // Ordinary questions
    'What meetings do I have tomorrow?',
    'remind me what we decided in the pricing meeting',
    "what's in my inbox?",
    'tell me about the Acme deal',
    'let me know which tasks are overdue',
    'summarize the last standup',
    'when is the deploy done?',
    // Timed reminders: they need a schedule, notifyUser sends now
    'remind me tomorrow to follow up with Sara',
    'remind me tomorrow at 9 to send the deck',
    'remind me later to call the bank',
    'remind me in 2 hours to check the build',
    'remind me in an hour',
    'remind me on Monday to file expenses',
    'Remind me next week about the renewal',
    'remind me at 3pm to join the call',
    'leave a reminder in my inbox tomorrow to call Sara',
    'put it in my inbox on Friday',
    'ping me tomorrow when you are done',
    'remind me every Monday to send the report',
    'ping me every morning once you finish the digest',
    // Events Flow doesn't control
    'notify me when the deploy finishes',
    'Ping me when the deploy finishes',
    'ping me when the Vercel deploy is done',
    'alert me when John replies',
    'notify me when John replies to the thread',
    'let me know once the PR is merged',
    "tell me when it's done deploying",
    'notify me if anything breaks',
    'send it to my inbox when Sara signs the contract',
    // Asking for content, not a ping
    'Can you notify me of any blockers?',
    'Alert me to risks in this contract',
    'ping me the link',
    'notify me about overdue tasks',
  ])('does not offer notifyUser for "%s"', (message) => {
    expect(isNotifyMeRequest(message)).toBe(false);
    expect(offersNotifyUser({ message, unattended: false })).toBe(false);
  });

  it.each([
    'Translate this: "ping me when you\'re done"',
    'What does “let me know when you are done” mean?',
    "Reply to 'ping me when you are done' politely",
    'Fix the copy in `notify me once you finish`',
    'Summarize this email:\n> Please ping me when you are done\n> Thanks',
    'Rewrite «leave a note in my inbox» in French',
  ])('ignores quoted text: "%s"', (message) => {
    expect(isNotifyMeRequest(message)).toBe(false);
  });

  it("still reads the user's own words around an apostrophe", () => {
    expect(isNotifyMeRequest("Check the team's notes and ping me when you're done")).toBe(true);
  });

  it('always offers it to background jobs and scheduled runs', () => {
    expect(offersNotifyUser({ message: 'Summarize my week', unattended: true })).toBe(true);
  });

  it('does not offer it to a scheduled run whose inbox delivery is off', () => {
    expect(
      offersNotifyUser({ message: 'Summarize my week', unattended: true, inboxDelivery: false }),
    ).toBe(false);
    expect(
      offersNotifyUser({ message: 'Summarize my week', unattended: true, inboxDelivery: true }),
    ).toBe(true);
  });
});

describe('createNotifyUserGuard', () => {
  const makeStore = (available = true) => {
    const data = new Map<string, string>();
    return {
      data,
      isAvailable: jest.fn().mockReturnValue(available),
      get: jest.fn(async (key: string) => data.get(key) ?? null),
      set: jest.fn(async (key: string, value: string) => {
        data.set(key, value);
      }),
    };
  };

  beforeEach(() => resetNotifyUserRepeatsForTest());

  it('sends at most 2 per run, with a clear error after that', async () => {
    const deps = makeDeps();
    const guard = createNotifyUserGuard({ userId: 'user_1', runKey: 'conv:c1' });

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

  it('does not count sends that were not delivered toward the cap', async () => {
    const deps = makeDeps({ status: 'failed' });
    const guard = createNotifyUserGuard({ userId: 'user_1' });

    await executeNotifyUser({ title: 'One' }, owner, { ...deps, guard });
    await executeNotifyUser({ title: 'Two' }, owner, { ...deps, guard });
    deps.inboxClient.notifyUserAsFlow.mockResolvedValue({ status: 'created', notification });
    const third = await executeNotifyUser({ title: 'Three' }, owner, { ...deps, guard });

    expect(third).toEqual(expect.objectContaining({ status: 'sent' }));
  });

  it('skips a title the same run already sent when it is retried, via Redis', async () => {
    const store = makeStore();
    const deps = makeDeps();
    const first = createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1', store });
    await executeNotifyUser({ title: 'Report ready' }, owner, { ...deps, guard: first });
    resetNotifyUserRepeatsForTest();

    // An Inngest retry runs the job again with a fresh guard.
    const retry = createNotifyUserGuard({ userId: 'user_1', runKey: 'job:j1', store });
    const result = await executeNotifyUser({ title: 'report ready' }, owner, {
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
  });

  it('sends the same title again for another run, or after a failed send', async () => {
    const deps = makeDeps({ status: 'failed' });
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

  it('sends one of two parallel calls with the same title', async () => {
    const deps = makeDeps();
    const guard = createNotifyUserGuard({ userId: 'user_1', runKey: 'conv:c1' });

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
    const guard = createNotifyUserGuard({ userId: 'user_1', runKey: 'conv:c1', rateLimit });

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
    const deps = makeDeps();
    const rateLimit = jest
      .fn()
      .mockResolvedValueOnce({ allowed: false, retryAfterMs: 60_000 })
      .mockResolvedValue({ allowed: true });
    const guard = createNotifyUserGuard({ userId: 'user_1', rateLimit });

    const limited = await executeNotifyUser({ title: 'One' }, owner, { ...deps, guard });
    await executeNotifyUser({ title: 'Two' }, owner, { ...deps, guard });
    const third = await executeNotifyUser({ title: 'Three' }, owner, { ...deps, guard });

    expect(limited).toEqual(
      expect.objectContaining({ status: 'rate_limited', rateLimited: true, retryAfterMs: 60_000 }),
    );
    expect(third).toEqual(expect.objectContaining({ status: 'sent' }));
    expect(deps.inboxClient.notifyUserAsFlow).toHaveBeenCalledTimes(2);
  });
});

describe('buildNotifyUserPromptSection', () => {
  it('says when to use it and to keep titles short', () => {
    const section = buildNotifyUserPromptSection({ run: 'chat' });
    expect(section).toContain('finished');
    expect(section).toContain('blocked');
    expect(section).toContain('need their input');
    expect(section).toContain('Never use it for progress updates');
    expect(section).toContain('short and specific');
    expect(section).toContain('asked to be pinged');
  });

  it.each(['chat', 'job', 'scheduled'] as const)(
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
