import { buildToolPickerPrompt, parseToolPickerResponse } from './tool-router';
import type { ToolDefinition } from '../ai';

describe('parseToolPickerResponse', () => {
  const allowedTools = ['getRecentMeetings', 'getMeetingSummary', 'searchMeetings'];

  it('filters to allowed tools from JSON', () => {
    const response = `\`\`\`json
{
  "tools": ["getRecentMeetings", "getMeetingSummary", "unknownTool"]
}
\`\`\``;

    const result = parseToolPickerResponse(response, allowedTools);

    expect(result).toEqual(['getRecentMeetings', 'getMeetingSummary']);
  });

  it('falls back to matching tool names in plain text', () => {
    const response = 'Use getRecentMeetings first, then getMeetingSummary for details.';

    const result = parseToolPickerResponse(response, allowedTools);

    expect(result).toEqual(['getRecentMeetings', 'getMeetingSummary']);
  });

  it('returns empty array when no tools match', () => {
    const response = '{"tools":["unknownTool"]}';

    const result = parseToolPickerResponse(response, allowedTools);

    expect(result).toEqual([]);
  });

  it('builds mixed-intent prompts with task-preserving guidance', () => {
    const tools: Record<string, ToolDefinition> = {
      prepareBulkCreateTasks: {
        description: 'Prepare multiple Linear tasks for creation.',
        inputSchema: {} as never,
        execute: jest.fn(),
      },
      listVercelProjects: {
        description: 'List Vercel projects for a team.',
        inputSchema: {} as never,
        execute: jest.fn(),
      },
    };

    const prompt = buildToolPickerPrompt(
      'create these tasks about the Vercel API gateway',
      'task',
      tools,
      5,
      {
        candidateIntents: ['task', 'vercel'],
        mixedIntent: true,
      },
    );

    expect(prompt).toContain('Candidate intents: task, vercel');
    expect(prompt).toContain('mixed-domain request');
    expect(prompt).toContain('keep the relevant task mutation tool');
  });
});
