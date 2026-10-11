import { NotFoundException } from '@nestjs/common';
import type { RequestUser } from '../../common';
import { ActionDispatcherService } from './action-dispatcher.service';

const user = { id: 'user_1', organizationId: 'org_1' } as RequestUser;

function actionRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'act_1',
    meetingId: 'meeting_1',
    transcriptionId: 'tr_1',
    organizationId: 'org_1',
    intent: 'COMMITMENT',
    kind: 'CREATE_TASK',
    routing: 'DIRECT',
    status: 'PENDING',
    confidence: 0.9,
    spanSegmentId: 'seg_10',
    spanStartTime: 1722,
    spanEndTime: 1730,
    spanQuote: 'Sara, can you own the redirect fix?',
    overviewRef: null,
    proposal: { kind: 'CREATE_TASK', title: 'Fix the post-login redirect', providerType: 'LINEAR' },
    suggestionId: null,
    result: null,
    executedAt: null,
    fromLivePass: false,
    aiModel: 'test',
    createdAt: new Date('2026-10-07T09:00:00Z'),
    updatedAt: new Date('2026-10-07T09:00:00Z'),
    ...overrides,
  };
}

function setup(
  row: ReturnType<typeof actionRow> | undefined,
  options: { claimed?: boolean; afterLostClaim?: ReturnType<typeof actionRow> } = {},
) {
  // update().set().where() is awaited for writes and .returning() for the claim.
  const claimReturning = jest
    .fn()
    .mockResolvedValue(options.claimed === false ? [] : [{ id: 'act_1' }]);
  const set = jest.fn(() => ({
    where: jest.fn(() => ({
      returning: claimReturning,
      then: (resolve: (value: undefined) => unknown) => Promise.resolve(undefined).then(resolve),
    })),
  }));
  const selectWhere = jest
    .fn()
    .mockResolvedValueOnce(row ? [row] : [])
    .mockResolvedValue(options.afterLostClaim ? [options.afterLostClaim] : row ? [row] : []);
  const drizzle = {
    db: {
      select: jest.fn(() => ({ from: jest.fn(() => ({ where: selectWhere })) })),
      update: jest.fn(() => ({ set })),
    },
  };
  const taskClient = { createTaskFromAction: jest.fn() };
  const commClient = {
    listChannels: jest.fn(),
    listTeamsChannels: jest.fn(),
    listUsers: jest.fn(),
    listTeamsUsers: jest.fn(),
    sendMessage: jest.fn(),
    sendTeamsMessage: jest.fn(),
    sendTeamsDirectMessage: jest.fn(),
  };
  const service = new ActionDispatcherService(
    drizzle as never,
    taskClient as never,
    commClient as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { service, set, taskClient, commClient };
}

describe('ActionDispatcherService', () => {
  it('404s for an action outside the meeting or organization', async () => {
    const { service } = setup(undefined);
    await expect(service.dispatch('meeting_1', 'act_1', user)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('files a ticket with the moment it came from, and keeps the result', async () => {
    const { service, set, taskClient } = setup(actionRow());
    taskClient.createTaskFromAction.mockResolvedValue({
      internalTaskId: 'ext_1',
      externalTaskId: 'lin_abc',
      externalTaskKey: 'COL-184',
      externalTaskUrl: 'https://linear.app/acme/issue/COL-184',
    });

    const response = await service.dispatch('meeting_1', 'act_1', user);

    expect(taskClient.createTaskFromAction).toHaveBeenCalledWith({
      organizationId: 'org_1',
      userId: 'user_1',
      actionId: 'act_1',
      meetingId: 'meeting_1',
      title: 'Fix the post-login redirect',
      description: 'Sara, can you own the redirect fix?',
      providerType: 'LINEAR',
      assigneeExternalId: undefined,
      assigneeName: undefined,
      dueDate: undefined,
      sourceSegmentId: 'seg_10',
      sourceStartTime: 1722,
    });
    expect(response).toMatchObject({
      success: true,
      status: 'EXECUTED',
      externalTaskKey: 'COL-184',
    });
    expect(set).toHaveBeenNthCalledWith(1, { status: 'DISPATCHING' });
    expect(set).toHaveBeenLastCalledWith({
      status: 'EXECUTED',
      result: {
        externalTaskId: 'lin_abc',
        externalTaskKey: 'COL-184',
        externalTaskUrl: 'https://linear.app/acme/issue/COL-184',
      },
      executedAt: expect.any(Date),
    });
  });

  it('counts a filed ticket that task-service could not cache yet', async () => {
    const { service, set, taskClient } = setup(actionRow());
    taskClient.createTaskFromAction.mockResolvedValue({
      externalTaskId: 'lin_abc',
      externalTaskKey: 'COL-184',
      externalTaskUrl: 'https://linear.app/acme/issue/COL-184',
    });

    await expect(service.dispatch('meeting_1', 'act_1', user)).resolves.toMatchObject({
      success: true,
      status: 'EXECUTED',
    });
    expect(set).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'EXECUTED' }));
  });

  it('reports why a ticket could not be filed and leaves the action pending', async () => {
    const { service, set, taskClient } = setup(actionRow());
    taskClient.createTaskFromAction.mockResolvedValue({ error: 'Service error: 503' });

    await expect(service.dispatch('meeting_1', 'act_1', user)).resolves.toEqual({
      success: false,
      status: 'PENDING',
      error: 'Service error: 503',
    });
    // The claim is released back to where it was.
    expect(set).toHaveBeenLastCalledWith({ status: 'PENDING' });
  });

  it('returns what an executed action produced instead of running it twice', async () => {
    const { service, taskClient } = setup(
      actionRow({ status: 'EXECUTED', result: { externalTaskKey: 'COL-184' } }),
    );

    await expect(service.dispatch('meeting_1', 'act_1', user)).resolves.toMatchObject({
      success: true,
      status: 'EXECUTED',
      externalTaskKey: 'COL-184',
    });
    expect(taskClient.createTaskFromAction).not.toHaveBeenCalled();
  });

  it('sends a message to the channel the action named, and keeps a link', async () => {
    const { service, set, commClient } = setup(
      actionRow({
        kind: 'SEND_MESSAGE',
        proposal: { kind: 'SEND_MESSAGE', title: 'Launch moves to Thursday', channel: '#launch' },
      }),
    );
    commClient.listChannels.mockResolvedValue({
      channels: [{ id: 'C0LAUNCH01', name: 'launch', isPrivate: false, isMember: true }],
    });
    commClient.listTeamsChannels.mockResolvedValue({ channels: [], error: 'not connected' });
    commClient.sendMessage.mockResolvedValue({
      type: 'slack_send_message',
      success: true,
      channelId: 'C0LAUNCH01',
      messageTs: '1696512345.123456',
    });

    const response = await service.dispatch('meeting_1', 'act_1', user);

    expect(commClient.sendMessage).toHaveBeenCalledWith(
      { organizationId: 'org_1', userId: 'user_1' },
      'C0LAUNCH01',
      'Launch moves to Thursday',
    );
    expect(commClient.listUsers).not.toHaveBeenCalled();
    expect(response).toEqual({
      success: true,
      status: 'EXECUTED',
      messageUrl: 'https://slack.com/archives/C0LAUNCH01/p1696512345123456',
      messageTarget: '#launch',
    });
    expect(set).toHaveBeenLastCalledWith(
      expect.objectContaining({
        result: {
          channel: 'slack',
          channelId: 'C0LAUNCH01',
          messageTs: '1696512345.123456',
          messageUrl: 'https://slack.com/archives/C0LAUNCH01/p1696512345123456',
          messageTarget: '#launch',
        },
      }),
    );
  });

  it('does not send when it cannot tell who the message is for', async () => {
    const { service, commClient } = setup(
      actionRow({
        kind: 'SEND_MESSAGE',
        proposal: { kind: 'SEND_MESSAGE', title: 'Discount is 31%', recipientName: 'Maya' },
      }),
    );
    commClient.listUsers.mockResolvedValue({
      users: [
        { id: 'U1', name: 'maya', realName: 'Maya Ross', isBot: false, isDeleted: false },
        { id: 'U2', name: 'mayap', realName: 'Maya Patel', isBot: false, isDeleted: false },
      ],
    });

    await expect(service.dispatch('meeting_1', 'act_1', user)).resolves.toEqual({
      success: false,
      status: 'PENDING',
      error: 'More than one person matches "Maya"',
    });
    expect(commClient.sendMessage).not.toHaveBeenCalled();
  });

  it('does not run an action another dispatch is running', async () => {
    const { service, taskClient } = setup(actionRow(), { claimed: false });

    await expect(service.dispatch('meeting_1', 'act_1', user)).resolves.toEqual({
      success: false,
      status: 'DISPATCHING',
      error: 'This action is already running',
    });
    expect(taskClient.createTaskFromAction).not.toHaveBeenCalled();
  });

  it('returns the result when the other dispatch finished first', async () => {
    const { service, taskClient } = setup(actionRow(), {
      claimed: false,
      afterLostClaim: actionRow({ status: 'EXECUTED', result: { externalTaskKey: 'COL-184' } }),
    });

    await expect(service.dispatch('meeting_1', 'act_1', user)).resolves.toMatchObject({
      success: true,
      externalTaskKey: 'COL-184',
    });
    expect(taskClient.createTaskFromAction).not.toHaveBeenCalled();
  });

  it('releases the claim when dispatch throws', async () => {
    const { service, set, taskClient } = setup(actionRow({ status: 'DISMISSED' }));
    taskClient.createTaskFromAction.mockRejectedValue(new Error('socket hang up'));

    await expect(service.dispatch('meeting_1', 'act_1', user)).resolves.toMatchObject({
      success: false,
      error: 'socket hang up',
    });
    expect(set).toHaveBeenLastCalledWith({ status: 'DISMISSED' });
  });

  it('messages a person in Teams when that is where they are', async () => {
    const { service, set, commClient } = setup(
      actionRow({
        kind: 'SEND_MESSAGE',
        proposal: { kind: 'SEND_MESSAGE', title: 'Contract is signed', recipientName: 'Dana' },
      }),
    );
    commClient.listUsers.mockResolvedValue({ users: [], error: 'not connected' });
    commClient.listTeamsUsers.mockResolvedValue({
      users: [{ id: 'aad_dana', displayName: 'Dana Okafor' }],
    });
    commClient.sendTeamsDirectMessage.mockResolvedValue({
      delivered: true,
      conversationId: 'a:conv',
      messageId: 'msg_1',
    });

    await expect(service.dispatch('meeting_1', 'act_1', user)).resolves.toEqual({
      success: true,
      status: 'EXECUTED',
      messageTarget: 'Dana Okafor',
    });
    expect(commClient.sendTeamsDirectMessage).toHaveBeenCalledWith(
      { organizationId: 'org_1', userId: 'user_1' },
      'aad_dana',
      'Contract is signed',
    );
    expect(set).toHaveBeenLastCalledWith(
      expect.objectContaining({
        result: { channel: 'teams', channelId: 'a:conv', messageTarget: 'Dana Okafor' },
      }),
    );
  });

  it('links a Slack DM through the conversation Slack reports', async () => {
    const { service, set, commClient } = setup(
      actionRow({
        kind: 'SEND_MESSAGE',
        proposal: { kind: 'SEND_MESSAGE', title: 'Discount is 31%', recipientName: 'Maya Ross' },
      }),
    );
    commClient.listUsers.mockResolvedValue({
      users: [
        { id: 'U0MAYA0001', name: 'maya', realName: 'Maya Ross', isBot: false, isDeleted: false },
      ],
    });
    commClient.listTeamsUsers.mockResolvedValue({ users: [] });
    commClient.sendMessage.mockResolvedValue({
      type: 'slack_send_message',
      success: true,
      channelId: 'D0DM000001',
      messageTs: '1696512345.123456',
      permalink: 'https://acme.slack.com/archives/D0DM000001/p1696512345123456',
    });

    await service.dispatch('meeting_1', 'act_1', user);

    expect(set).toHaveBeenLastCalledWith(
      expect.objectContaining({
        result: expect.objectContaining({
          channelId: 'D0DM000001',
          messageUrl: 'https://acme.slack.com/archives/D0DM000001/p1696512345123456',
          messageTarget: 'Maya Ross',
        }),
      }),
    );
  });
});
