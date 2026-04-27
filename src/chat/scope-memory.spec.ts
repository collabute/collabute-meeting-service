import {
  CONVERSATION_SCOPE_TTL_SECONDS,
  extractScopeTopics,
  getScopedIntentHints,
  mergeConversationScope,
} from './scope-memory';

describe('scope-memory', () => {
  it('merges nested scope entities without dropping existing values', () => {
    const merged = mergeConversationScope(
      {
        vercel: { teamId: 'team_1', logType: 'runtime' },
        slack: { channelId: 'C123' },
        topics: ['vercel'],
        lastIntent: 'vercel',
      },
      {
        vercel: { projectId: 'proj_1', projectName: 'collabute-web' },
        slack: { channelName: '#deploys' },
        lastToolCalls: ['listVercelDeployments', 'getSlackConversations'],
        topics: ['deployment'],
      },
    );

    expect(merged.vercel).toEqual({
      teamId: 'team_1',
      logType: 'runtime',
      projectId: 'proj_1',
      projectName: 'collabute-web',
    });
    expect(merged.slack).toEqual({ channelId: 'C123', channelName: '#deploys' });
    expect(merged.topics).toEqual(['vercel', 'deployment']);
    expect(merged.lastIntent).toBe('vercel');
    expect(merged.lastToolCalls).toEqual(['listVercelDeployments', 'getSlackConversations']);
  });

  it('extracts stable scope topics from messages and identifiers', () => {
    const topics = extractScopeTopics(
      'Check the Vercel deployment for SAH-42 and post the result to Slack',
      'vercel',
    );

    expect(topics).toEqual(
      expect.arrayContaining(['vercel', 'deployment', 'slack', 'task', 'SAH-42']),
    );
  });

  it('infers task follow-up intent from stored task scope', () => {
    const hints = getScopedIntentHints('assign it to Alex', {
      task: { taskId: 'task_1', taskKey: 'SAH-1', taskTitle: 'Fix login' },
      lastIntent: 'task',
    });

    expect(hints.hasTask).toBe(true);
    expect(hints.hasSlack).toBe(false);
  });

  it('infers slack follow-up intent from stored channel scope', () => {
    const hints = getScopedIntentHints('reply there with the deployment update', {
      slack: { channelId: 'C123', channelName: '#deploys', threadTs: '123.45' },
      lastIntent: 'slack',
    });

    expect(hints.hasSlack).toBe(true);
  });

  it('uses 7 day TTL for scope memory', () => {
    expect(CONVERSATION_SCOPE_TTL_SECONDS).toBe(604800);
  });
});
