import type { FlowMessageOutcome, InboxNotificationResponse } from '../common/clients/inbox.client';
import {
  buildNotifyUserPromptSection,
  executeNotifyUser,
  isAllowedActionUrl,
  isNotifyMeRequest,
  offersNotifyUser,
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
    'collabute://open',
    'https://example.com/report?id=1',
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
    const deps = makeDeps({ status: 'skipped', reason: 'agent_messages_disabled' });

    const result = await executeNotifyUser({ title: 'Hi' }, owner, deps);

    expect(deps.websocket.emitInboxNotification).not.toHaveBeenCalled();
    expect(result).toEqual(
      expect.objectContaining({
        success: false,
        status: 'skipped',
        delivered: false,
        reason: 'agent_messages_disabled',
      }),
    );
    expect(result).not.toHaveProperty('error');
    expect('message' in result && result.message).toContain('Do not retry');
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
      { title: 'Hi', actionUrl: 'https://u:p@example.com' },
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
    'Ping me when the deploy finishes',
    'remind me in the inbox to review the Acme contract',
    'leave a note in my inbox about the pricing call',
    'let me know when you are done',
    "tell me once it's ready",
    'remind me tomorrow to follow up with Sara',
    'notify me if anything breaks',
  ])('offers notifyUser for "%s"', (message) => {
    expect(isNotifyMeRequest(message)).toBe(true);
    expect(offersNotifyUser({ message, unattended: false })).toBe(true);
  });

  it.each([
    'What meetings do I have tomorrow?',
    'remind me what we decided in the pricing meeting',
    "what's in my inbox?",
    'tell me about the Acme deal',
    'let me know which tasks are overdue',
    'summarize the last standup',
    'when is the deploy done?',
  ])('does not offer notifyUser for "%s"', (message) => {
    expect(isNotifyMeRequest(message)).toBe(false);
    expect(offersNotifyUser({ message, unattended: false })).toBe(false);
  });

  it('always offers it to background jobs and scheduled runs', () => {
    expect(offersNotifyUser({ message: 'Summarize my week', unattended: true })).toBe(true);
  });
});

describe('buildNotifyUserPromptSection', () => {
  it('says when to use it and to keep titles short', () => {
    const section = buildNotifyUserPromptSection({ unattended: false });
    expect(section).toContain('finished');
    expect(section).toContain('blocked');
    expect(section).toContain('need their input');
    expect(section).toContain('Never use it for progress updates');
    expect(section).toContain('short and specific');
    expect(section).toContain('asked to be pinged');
  });

  it('tells unattended runs not to repeat the result', () => {
    expect(buildNotifyUserPromptSection({ unattended: true })).toContain(
      'not to repeat the result',
    );
  });
});
