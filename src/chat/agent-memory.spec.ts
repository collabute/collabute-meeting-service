import {
  extractAgentMemoriesFromConversation,
  formatAgentUserContext,
  scheduledReportOf,
  selectRelevantAgentMemories,
} from './agent-memory';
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

describe('extractAgentMemoriesFromConversation', () => {
  const extracted = JSON.stringify({
    memories: [
      {
        type: 'preference',
        content: 'Sam prefers briefs that end with a "What may be missing" section.',
        source: 'user_explicit',
        confidence: 0.9,
      },
      {
        type: 'context',
        content:
          'An enterprise prospect said $249/month was too expensive; Dana owns the follow-up.',
        source: 'user_explicit',
        confidence: 0.8,
      },
    ],
  });
  const aiService = () => ({ generateChatText: jest.fn().mockResolvedValue(extracted) });
  const report = [
    {
      role: 'assistant' as const,
      content:
        '# One prospect needs an answer\n\nSam, the enterprise prospect said $249/month was too expensive. Dana owns the follow-up.',
    },
  ];

  it('keeps preferences and sources from a conversation as the model returns them', async () => {
    const ai = aiService();
    const memories = await extractAgentMemoriesFromConversation({
      aiService: ai,
      userId: 'user_1',
      organizationId: 'org_1',
      messages: [
        { role: 'user', content: 'Always end briefs with what may be missing.' },
        ...report,
      ],
    });

    expect(memories.map((memory) => [memory.type, memory.source])).toEqual([
      ['preference', 'user_explicit'],
      ['context', 'user_explicit'],
    ]);
    const [request] = ai.generateChatText.mock.calls[0];
    expect(request.messages[0].content).toMatch(
      /^Extract durable memories from the conversation\./,
    );
  });

  it('keeps only findings from a scheduled report, never as something the user said', async () => {
    const ai = aiService();
    const memories = await extractAgentMemoriesFromConversation({
      aiService: ai,
      userId: 'user_1',
      organizationId: 'org_1',
      messages: report,
      kind: 'report',
    });

    expect(memories).toHaveLength(1);
    expect(memories[0]).toMatchObject({ type: 'context', source: 'conversation' });
    expect(memories[0].content).toContain('$249/month');

    const [request] = ai.generateChatText.mock.calls[0];
    expect(request.messages[0].content).toContain('never extract preferences');
    expect(request.messages[0].content).toContain('recommended next steps are not decisions');
    expect(request.messages[1].content).toMatch(/^Report:\n1\. ASSISTANT: # One prospect/);
  });

  it("never reads the desktop's formatting hint as something the user said", async () => {
    const ai = aiService();
    const hint =
      "[assistant_hint]\nFormat responses for Collabute's desktop UI using clean, restrained Markdown.\n[/assistant_hint]";
    await extractAgentMemoriesFromConversation({
      aiService: ai,
      userId: 'user_1',
      organizationId: 'org_1',
      messages: [
        { role: 'user', content: `Always cc Dana on pricing emails.\n\n${hint}` },
        { role: 'assistant', content: 'Will do.' },
      ],
    });

    const [request] = ai.generateChatText.mock.calls[0];
    const transcript = request.messages[1].content as string;
    expect(transcript).toContain('USER: Always cc Dana on pricing emails.');
    expect(transcript).not.toMatch(/assistant_hint|restrained Markdown/);
  });

  it('skips a turn whose user message was only the hint', async () => {
    const ai = aiService();
    const memories = await extractAgentMemoriesFromConversation({
      aiService: ai,
      userId: 'user_1',
      organizationId: 'org_1',
      messages: [
        { role: 'user', content: '[assistant_hint]\nUse restrained Markdown.\n[/assistant_hint]' },
        { role: 'assistant', content: 'Hi!' },
      ],
    });

    expect(memories).toEqual([]);
    expect(ai.generateChatText).not.toHaveBeenCalled();
  });

  it('needs two messages for a conversation but one for a report', async () => {
    const ai = aiService();
    const base = { aiService: ai, userId: 'user_1', organizationId: 'org_1', messages: report };

    expect(await extractAgentMemoriesFromConversation(base)).toEqual([]);
    expect(ai.generateChatText).not.toHaveBeenCalled();
    expect(await extractAgentMemoriesFromConversation({ ...base, kind: 'report' })).toHaveLength(1);
  });
});

describe('scheduledReportOf', () => {
  it('is the last assistant message, alone', () => {
    expect(
      scheduledReportOf([
        { role: 'user', content: 'You are writing "Daily brief"… Prefer read-only tools…' },
        { role: 'assistant', content: 'Quiet day, nothing is slipping.' },
      ]),
    ).toEqual([{ role: 'assistant', content: 'Quiet day, nothing is slipping.' }]);
  });

  it('is nothing when the run wrote nothing', () => {
    expect(scheduledReportOf([{ role: 'user', content: 'Prefer read-only tools.' }])).toBeNull();
    expect(
      scheduledReportOf([
        { role: 'user', content: 'Prefer read-only tools.' },
        { role: 'assistant', content: '   ' },
      ]),
    ).toBeNull();
  });
});
