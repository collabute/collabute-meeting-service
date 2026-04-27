import { formatAgentUserContext, selectRelevantAgentMemories } from './agent-memory';
import type { AgentMemory } from './agent-memory.types';

const createMemory = (overrides: Partial<AgentMemory>): AgentMemory => ({
  id: 'mem_1',
  userId: 'user_1',
  organizationId: 'org_1',
  type: 'fact',
  content: 'User is focused on Vercel deployments.',
  source: 'conversation',
  confidence: 0.9,
  createdAt: '2026-04-14T00:00:00.000Z',
  lastReferencedAt: '2026-04-14T00:00:00.000Z',
  ...overrides,
});

describe('selectRelevantAgentMemories', () => {
  it('always keeps high-confidence memories', () => {
    const selected = selectRelevantAgentMemories(
      [createMemory({ confidence: 0.92, content: 'User prefers concise answers.' })],
      'show me my calendar',
      'calendar',
    );

    expect(selected).toHaveLength(1);
  });

  it('keeps medium-confidence memories only when relevant to query or intent', () => {
    const selected = selectRelevantAgentMemories(
      [
        createMemory({
          id: 'mem_2',
          confidence: 0.65,
          content: 'User often asks about Slack launch channels.',
        }),
        createMemory({
          id: 'mem_3',
          confidence: 0.66,
          content: 'User usually reviews billing reports on Fridays.',
        }),
      ],
      'post this to Slack',
      'slack',
    );

    expect(selected.map((memory) => memory.id)).toEqual(['mem_2']);
  });

  it('keeps low-confidence memories only on explicit token match', () => {
    const selected = selectRelevantAgentMemories(
      [
        createMemory({
          id: 'mem_4',
          confidence: 0.3,
          content: 'Preferred project is collabute-web.',
        }),
        createMemory({
          id: 'mem_5',
          confidence: 0.2,
          content: 'Prefers Friday summaries.',
        }),
      ],
      'check collabute-web deployments',
      'vercel',
    );

    expect(selected.map((memory) => memory.id)).toEqual(['mem_4']);
  });
});

describe('formatAgentUserContext', () => {
  it('formats populated user context into prompt-safe lines', () => {
    const formatted = formatAgentUserContext({
      recentTasks: ['SAH-1', 'SAH-2'],
      recentMeetings: ['Planning sync'],
      preferredChannels: ['#launches'],
      preferredProjects: ['collabute-web'],
      workPatterns: ['usually asks about deployments on Monday mornings'],
    });

    expect(formatted).toContain('recentTasks: SAH-1, SAH-2');
    expect(formatted).toContain('preferredChannels: #launches');
    expect(formatted).toContain('preferredProjects: collabute-web');
  });
});
