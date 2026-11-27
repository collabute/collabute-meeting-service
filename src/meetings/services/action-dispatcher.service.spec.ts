import { NotFoundException } from '@nestjs/common';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { RequestUser } from '../../common';
import { ActionDispatcherService } from './action-dispatcher.service';

const user = { id: 'user_1', organizationId: 'org_1' } as RequestUser;
const viewer = {
  userId: 'user_1',
  organizationId: 'org_1',
  email: 'user@example.com',
};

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
    proposal: {
      kind: 'CREATE_TASK',
      title: 'Fix the post-login redirect',
      providerType: 'LINEAR',
    },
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
  options: {
    claimed?: boolean;
    afterLostClaim?: ReturnType<typeof actionRow>;
  } = {},
) {
  // update().set().where() is awaited for writes and .returning() for the claim.
  const claimReturning = jest
    .fn()
    .mockResolvedValue(options.claimed === false ? [] : [{ id: 'act_1' }]);
  const updateWhere = jest.fn((_condition: SQL) => ({
    returning: claimReturning,
    then: (resolve: (value: undefined) => unknown) => Promise.resolve(undefined).then(resolve),
  }));
  const set = jest.fn(() => ({ where: updateWhere }));
  const selectWhere = jest
    .fn()
    .mockResolvedValueOnce(row ? [row] : [])
    .mockResolvedValue(options.afterLostClaim ? [options.afterLostClaim] : row ? [row] : []);
  const drizzle = {
    db: {
      select: jest.fn(() => ({
        from: jest.fn(() => ({ where: selectWhere })),
      })),
      update: jest.fn(() => ({ set })),
    },
  };
  const commClient = {
    listChannels: jest.fn(),
    listUsers: jest.fn(),
    sendMessage: jest.fn(),
  };
  const values = new Map<string, unknown>();
  const redis = {
    isAvailable: jest.fn().mockReturnValue(true),
    getJSON: jest.fn(async (key: string) => values.get(key) ?? null),
    setJSON: jest.fn(async (key: string, value: unknown) => {
      values.set(key, JSON.parse(JSON.stringify(value)));
    }),
    del: jest.fn(async (key: string) => {
      values.delete(key);
    }),
  };
  const accessService = {
    assertViewerCanAccessMeeting: jest.fn().mockResolvedValue({ canView: true }),
  };
  const service = new ActionDispatcherService(
    drizzle as never,
    commClient as never,
    {} as never,
    {} as never,
    {} as never,
    redis as never,
    accessService as never,
  );
  return {
    service,
    set,
    updateWhere,
    commClient,
    claimReturning,
    drizzle,
    redis,
    values,
    accessService,
  };
}

/** The SQL a drizzle condition renders to, to check what an update is limited to. */
function renderCondition(condition: SQL): { sql: string; params: unknown[] } {
  return new PgDialect().sqlToQuery(condition);
}

/** A SEND_MESSAGE action: a kind with side effects, so it is claimed. */
function messageRow(overrides: Record<string, unknown> = {}) {
  return actionRow({
    kind: 'SEND_MESSAGE',
    proposal: {
      kind: 'SEND_MESSAGE',
      title: 'Launch moves to Thursday',
      channel: '#launch',
    },
    ...overrides,
  });
}

function launchChannel(commClient: ReturnType<typeof setup>['commClient']) {
  commClient.listChannels.mockResolvedValue({
    channels: [{ id: 'C0LAUNCH01', name: 'launch', isPrivate: false, isMember: true }],
  });
}

describe('ActionDispatcherService', () => {
  it('404s for an action outside the meeting or organization', async () => {
    const { service } = setup(undefined);
    await expect(service.dispatch('meeting_1', 'act_1', user)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('hands an action item to Flow instead of filing it anywhere', async () => {
    const { service, set } = setup(
      actionRow({
        proposal: {
          kind: 'CREATE_TASK',
          title: 'Fix the post-login redirect',
          providerType: 'LINEAR',
          assigneeName: 'Sara Chen',
          dueDate: '2026-10-10',
        },
      }),
    );

    const response = await service.dispatch('meeting_1', 'act_1', user);

    expect(response).toEqual({
      success: true,
      status: 'PENDING',
      chatPrompt: [
        'Create a Linear issue for this action item: "Fix the post-login redirect".',
        'From the meeting: "Sara, can you own the redirect fix?"',
        'Owner: Sara Chen',
        'Due: 2026-10-10',
        'Meeting action item id: act_1',
      ].join('\n'),
    });
    // Nothing was created, so the action stays a suggestion: no claim, no
    // EXECUTED. Only updatedAt is touched, so the final detection pass keeps it.
    expect(set).toHaveBeenCalledTimes(1);
    expect(Object.keys((set.mock.calls as unknown as Array<[object]>)[0]![0])).toEqual(['updatedAt']);
  });

  it('hands an action item over again on a repeat click', async () => {
    const { service, set } = setup(actionRow());

    await service.dispatch('meeting_1', 'act_1', user);
    const again = await service.dispatch('meeting_1', 'act_1', user);

    expect(again).toMatchObject({
      success: true,
      chatPrompt: expect.any(String),
    });
    expect(set).toHaveBeenCalledTimes(2);
    for (const [values] of set.mock.calls as unknown as Array<[object]>) {
      expect(Object.keys(values)).toEqual(['updatedAt']);
    }
  });

  it('shows an action item that was already filed instead of offering to file it again', async () => {
    const { service, set } = setup(
      actionRow({
        status: 'EXECUTED',
        result: {
          externalTaskId: 'lin_123',
          externalTaskKey: 'ENG-42',
          externalTaskUrl: 'https://linear.app/acme/issue/ENG-42',
        },
      }),
    );

    const response = await service.dispatch('meeting_1', 'act_1', user);

    expect(response).toMatchObject({
      success: true,
      status: 'EXECUTED',
      externalTaskKey: 'ENG-42',
      externalTaskUrl: 'https://linear.app/acme/issue/ENG-42',
    });
    expect(response.chatPrompt).toBeUndefined();
    expect(set).not.toHaveBeenCalled();
  });

  it('does not offer to file an action item again when a cut-off dispatch kept the issue', async () => {
    const { service, set } = setup(
      actionRow({
        status: 'DISPATCHING',
        result: { externalTaskKey: 'ENG-42' },
      }),
    );

    const response = await service.dispatch('meeting_1', 'act_1', user);

    expect(response).toMatchObject({
      success: true,
      status: 'EXECUTED',
      externalTaskKey: 'ENG-42',
    });
    expect(response.chatPrompt).toBeUndefined();
    expect(set).not.toHaveBeenCalled();
  });

  it('hands a stuck DISPATCHING action item off again and reopens it when nothing was filed', async () => {
    const { service, set, updateWhere, drizzle } = setup(
      actionRow({ status: 'DISPATCHING', result: null }),
    );

    const response = await service.dispatch('meeting_1', 'act_1', user);

    expect(response).toMatchObject({
      success: true,
      status: 'PENDING',
      chatPrompt: expect.stringContaining('Meeting action item id: act_1'),
    });
    // Touched first, then stored as PENDING too, so it can be dismissed; only
    // while still DISPATCHING.
    expect(drizzle.db.update).toHaveBeenCalledTimes(2);
    expect(set).toHaveBeenCalledWith({ status: 'PENDING' });
    const { sql, params } = renderCondition(updateWhere.mock.calls[1][0]);
    expect(sql).toContain('"status" = $');
    expect(params).toEqual(['act_1', 'DISPATCHING']);
  });

  it('still hands a stuck action item off when reopening it fails', async () => {
    const { service, updateWhere } = setup(actionRow({ status: 'DISPATCHING', result: null }));
    const touch = updateWhere.getMockImplementation()!;
    updateWhere.mockImplementationOnce(touch).mockImplementationOnce(() => {
      throw new Error('db down');
    });

    const response = await service.dispatch('meeting_1', 'act_1', user);

    expect(response).toMatchObject({ success: true, status: 'PENDING' });
  });

  it('only touches updatedAt when handing off a PENDING action item', async () => {
    const { service, drizzle, set, updateWhere } = setup(actionRow());

    await service.dispatch('meeting_1', 'act_1', user);

    expect(drizzle.db.update).toHaveBeenCalledTimes(1);
    expect(Object.keys((set.mock.calls as unknown as Array<[object]>)[0]![0])).toEqual(['updatedAt']);
    const { params } = renderCondition(updateWhere.mock.calls[0][0]);
    expect(params).toEqual(['act_1', 'meeting_1', 'org_1']);
  });

  it('hands nothing to Flow when the final detection pass already replaced the item', async () => {
    const { service, claimReturning, redis } = setup(actionRow());
    claimReturning.mockResolvedValueOnce([]);

    const response = await service.dispatch('meeting_1', 'act_1', user);

    expect(response).toMatchObject({ success: false, status: 'PENDING' });
    expect(response.chatPrompt).toBeUndefined();
    expect(redis.setJSON).not.toHaveBeenCalled();
  });

  it('records the handoff for this user, so Flow can link only an item it was handed', async () => {
    const { service, redis } = setup(actionRow());

    await service.dispatch('meeting_1', 'act_1', user);

    expect(redis.setJSON).toHaveBeenCalledWith(
      'flow:handoff:user_1:act_1',
      expect.objectContaining({
        actionId: 'act_1',
        meetingId: 'meeting_1',
        organizationId: 'org_1',
        userId: 'user_1',
        title: 'Fix the post-login redirect',
        conversationId: null,
      }),
      24 * 60 * 60,
    );
    await expect(service.findFlowTaskHandoff(viewer, 'act_1')).resolves.toMatchObject({
      actionId: 'act_1',
      title: 'Fix the post-login redirect',
    });
    // Another user (or organization) was never handed it.
    await expect(
      service.findFlowTaskHandoff({ ...viewer, userId: 'user_2' }, 'act_1'),
    ).resolves.toBeNull();
    await expect(
      service.findFlowTaskHandoff({ ...viewer, organizationId: 'org_2' }, 'act_1'),
    ).resolves.toBeNull();
  });

  it.each(['PENDING', 'DISPATCHING'])('links a handed-off action item that is still %s', async (status) => {
    const { service, values } = setup(actionRow({ status }));
    values.set('flow:handoff:user_1:act_1', {
      actionId: 'act_1',
      meetingId: 'meeting_1',
      organizationId: 'org_1',
      userId: 'user_1',
      title: 'Fix the post-login redirect',
      conversationId: null,
      handedOffAt: '2026-10-07T09:00:00Z',
    });

    await expect(service.findFlowTaskHandoff(viewer, 'act_1')).resolves.toMatchObject({
      actionId: 'act_1',
    });
  });

  it.each([['EXECUTED'], ['DISMISSED']])(
    'drops the link to a handed-off action item that is now %s',
    async (status) => {
      const { service, values } = setup(actionRow({ status }));
      values.set('flow:handoff:user_1:act_1', {
        actionId: 'act_1',
        meetingId: 'meeting_1',
        organizationId: 'org_1',
        userId: 'user_1',
        title: 'Fix the post-login redirect',
        conversationId: null,
        handedOffAt: '2026-10-07T09:00:00Z',
      });

      await expect(service.findFlowTaskHandoff(viewer, 'act_1')).resolves.toBeNull();
    },
  );

  it('drops the link when the handed-off action item is gone', async () => {
    const { service, values } = setup(undefined);
    values.set('flow:handoff:user_1:act_1', {
      actionId: 'act_1',
      meetingId: 'meeting_1',
      organizationId: 'org_1',
      userId: 'user_1',
      title: 'Fix the post-login redirect',
      conversationId: null,
      handedOffAt: '2026-10-07T09:00:00Z',
    });

    await expect(service.findFlowTaskHandoff(viewer, 'act_1')).resolves.toBeNull();
  });

  it('still hands the action item off when the handoff cannot be recorded', async () => {
    const { service, redis } = setup(actionRow());
    redis.setJSON.mockRejectedValue(new Error('ECONNRESET'));

    await expect(service.dispatch('meeting_1', 'act_1', user)).resolves.toMatchObject({
      success: true,
      chatPrompt: expect.any(String),
    });
  });

  describe('markTaskFiledThroughFlow', () => {
    it('marks the action item EXECUTED with the issue Flow filed', async () => {
      const { service, set, drizzle, accessService, values } = setup(actionRow());
      values.set('flow:handoff:user_1:act_1', { actionId: 'act_1' });

      const marked = await service.markTaskFiledThroughFlow(viewer, 'act_1', {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              id: 'lin_123',
              identifier: 'ENG-42',
              url: 'https://linear.app/acme/issue/ENG-42/fix-the-redirect',
            }),
          },
        ],
      });

      expect(marked).toBe(true);
      expect(accessService.assertViewerCanAccessMeeting).toHaveBeenCalledWith('meeting_1', viewer);
      expect(drizzle.db.update).toHaveBeenCalledTimes(1);
      expect(set).toHaveBeenCalledWith({
        status: 'EXECUTED',
        result: {
          externalTaskId: 'lin_123',
          externalTaskKey: 'ENG-42',
          externalTaskUrl: 'https://linear.app/acme/issue/ENG-42/fix-the-redirect',
        },
        executedAt: expect.any(Date),
      });
      // The handoff is used up.
      expect(values.has('flow:handoff:user_1:act_1')).toBe(false);
    });

    it('only marks an open action item: never a dismissed or filed one', async () => {
      const { service, updateWhere } = setup(actionRow());

      await service.markTaskFiledThroughFlow(viewer, 'act_1', {});

      const { sql, params } = renderCondition(updateWhere.mock.calls[0][0]);
      expect(sql).toMatch(/"status" in \(\$\d+, \$\d+\)/);
      expect(params).toEqual(expect.arrayContaining(['act_1', 'org_1', 'PENDING', 'DISPATCHING']));
      expect(params).not.toContain('DISMISSED');
      expect(params).not.toContain('EXECUTED');
    });

    it('does not mark a DISMISSED action item', async () => {
      // The status filter matches no row, as the database does for a dismissed item.
      const { service } = setup(actionRow({ status: 'DISMISSED' }), {
        claimed: false,
      });

      await expect(service.markTaskFiledThroughFlow(viewer, 'act_1', {})).resolves.toBe(false);
    });

    it('does not mark an action item on a meeting the user cannot access', async () => {
      const { service, accessService, drizzle } = setup(actionRow());
      accessService.assertViewerCanAccessMeeting.mockRejectedValue(
        new NotFoundException('Meeting not found'),
      );

      await expect(service.markTaskFiledThroughFlow(viewer, 'act_1', {})).resolves.toBe(false);
      expect(accessService.assertViewerCanAccessMeeting).toHaveBeenCalledWith('meeting_1', viewer);
      expect(drizzle.db.update).not.toHaveBeenCalled();
    });

    it('does not mark an id that names no action item in the organization', async () => {
      const { service, accessService, drizzle } = setup(undefined);

      await expect(service.markTaskFiledThroughFlow(viewer, 'act_1', {})).resolves.toBe(false);
      expect(accessService.assertViewerCanAccessMeeting).not.toHaveBeenCalled();
      expect(drizzle.db.update).not.toHaveBeenCalled();
    });

    it('shows the filed issue on the next click instead of offering to file it again', async () => {
      const { service } = setup(
        actionRow({
          status: 'EXECUTED',
          result: {
            externalTaskKey: 'ENG-42',
            externalTaskUrl: 'https://linear.app/a/issue/ENG-42',
          },
        }),
      );

      const response = await service.dispatch('meeting_1', 'act_1', user);

      expect(response).toMatchObject({
        status: 'EXECUTED',
        externalTaskKey: 'ENG-42',
      });
      expect(response.chatPrompt).toBeUndefined();
    });
  });

  it('returns what an executed action produced instead of running it twice', async () => {
    const { service, commClient } = setup(
      messageRow({ status: 'EXECUTED', result: { messageTarget: '#launch' } }),
    );

    await expect(service.dispatch('meeting_1', 'act_1', user)).resolves.toMatchObject({
      success: true,
      status: 'EXECUTED',
      messageTarget: '#launch',
    });
    expect(commClient.sendMessage).not.toHaveBeenCalled();
  });

  it('sends a message to the channel the action named, and keeps a link', async () => {
    const { service, set, commClient } = setup(
      actionRow({
        kind: 'SEND_MESSAGE',
        proposal: {
          kind: 'SEND_MESSAGE',
          title: 'Launch moves to Thursday',
          channel: '#launch',
        },
      }),
    );
    launchChannel(commClient);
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
        proposal: {
          kind: 'SEND_MESSAGE',
          title: 'Discount is 31%',
          recipientName: 'Maya',
        },
      }),
    );
    commClient.listUsers.mockResolvedValue({
      users: [
        {
          id: 'U1',
          name: 'maya',
          realName: 'Maya Ross',
          isBot: false,
          isDeleted: false,
        },
        {
          id: 'U2',
          name: 'mayap',
          realName: 'Maya Patel',
          isBot: false,
          isDeleted: false,
        },
      ],
    });

    await expect(service.dispatch('meeting_1', 'act_1', user)).resolves.toEqual({
      success: false,
      status: 'PENDING',
      error: 'More than one person matches "Maya"',
    });
    expect(commClient.sendMessage).not.toHaveBeenCalled();
  });

  it('reports why a message could not be sent and leaves the action pending', async () => {
    const { service, set, commClient } = setup(messageRow());
    launchChannel(commClient);
    commClient.sendMessage.mockResolvedValue({
      success: false,
      error: 'Service error: 503',
    });

    await expect(service.dispatch('meeting_1', 'act_1', user)).resolves.toEqual({
      success: false,
      status: 'PENDING',
      error: 'Service error: 503',
    });
    // The claim is released back to where it was.
    expect(set).toHaveBeenNthCalledWith(1, { status: 'DISPATCHING' });
    expect(set).toHaveBeenLastCalledWith({ status: 'PENDING' });
  });

  it('does not run an action another dispatch is running', async () => {
    const { service, commClient } = setup(messageRow(), { claimed: false });

    await expect(service.dispatch('meeting_1', 'act_1', user)).resolves.toEqual({
      success: false,
      status: 'DISPATCHING',
      error: 'This action is already running',
    });
    expect(commClient.sendMessage).not.toHaveBeenCalled();
  });

  it('returns the result when the other dispatch finished first', async () => {
    const { service, commClient } = setup(messageRow(), {
      claimed: false,
      afterLostClaim: messageRow({
        status: 'EXECUTED',
        result: { messageTarget: '#launch' },
      }),
    });

    await expect(service.dispatch('meeting_1', 'act_1', user)).resolves.toMatchObject({
      success: true,
      messageTarget: '#launch',
    });
    expect(commClient.sendMessage).not.toHaveBeenCalled();
  });

  it('releases the claim when dispatch throws', async () => {
    const { service, set, commClient } = setup(messageRow({ status: 'DISMISSED' }));
    launchChannel(commClient);
    commClient.sendMessage.mockRejectedValue(new Error('socket hang up'));

    await expect(service.dispatch('meeting_1', 'act_1', user)).resolves.toMatchObject({
      success: false,
      error: 'socket hang up',
    });
    expect(set).toHaveBeenLastCalledWith({ status: 'DISMISSED' });
  });

  it('links a Slack DM through the conversation Slack reports', async () => {
    const { service, set, commClient } = setup(
      actionRow({
        kind: 'SEND_MESSAGE',
        proposal: {
          kind: 'SEND_MESSAGE',
          title: 'Discount is 31%',
          recipientName: 'Maya Ross',
        },
      }),
    );
    commClient.listUsers.mockResolvedValue({
      users: [
        {
          id: 'U0MAYA0001',
          name: 'maya',
          realName: 'Maya Ross',
          isBot: false,
          isDeleted: false,
        },
      ],
    });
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
