import type { ToolCallData } from './tool-call.types';
import { buildFallbackResponse, buildToolSummary, isGenericResponse } from './response-guard';

const meetingSummaryToolCall: ToolCallData = {
  id: 'tool-1',
  toolName: 'getMeetingSummary',
  arguments: { meetingId: 'meeting-1' },
  success: true,
  result: {
    type: 'meeting_summary',
    meeting: {
      id: 'meeting-1',
      title: 'Netflix Parental Control Discussion',
      brief:
        "## Overview\nThis discussion focused on parental concerns regarding the appropriateness of children's programming on Netflix.",
    },
  },
};

const errorToolCall: ToolCallData = {
  id: 'tool-2',
  toolName: 'getTaskSuggestions',
  arguments: {},
  success: true,
  result: {
    type: 'task_suggestions',
    error: 'Failed to fetch task suggestions',
  },
};

const taskNotConnectedToolCall: ToolCallData = {
  id: 'tool-4',
  toolName: 'getMyTasks',
  arguments: { limit: 10 },
  success: true,
  result: {
    type: 'connect_prompt',
    notConnected: true,
    integrationType: 'linear',
    integrationName: 'Linear or Jira',
    reason: 'setup_required',
    requiredAction: 'open_settings',
    toolName: 'getMyTasks',
    message: 'I can help with that, but Linear or Jira isn\'t connected yet. Connect it and I\'ll continue.',
  },
};

const vercelBillingToolCall: ToolCallData = {
  id: 'tool-3',
  toolName: 'summarizeVercelBilling',
  arguments: {
    from: '2026-01-01T00:00:00.000Z',
    to: '2026-02-01T00:00:00.000Z',
  },
  success: true,
  result: {
    type: 'vercel_billing_summary',
    totalCost: { amount: 120.5, currency: 'USD' },
    topServices: [{ name: 'Serverless Functions', amount: 82.25, pct: 68.25 }],
    topProjects: [{ project: 'collabute', amount: 88.1, pct: 73.11 }],
    optimizationGaps: [
      {
        title: 'Preview traffic dominates spend',
        impactUsd: 18,
        suggestion: 'Reduce preview retention window',
      },
    ],
    notes: [],
  },
};

describe('isGenericResponse', () => {
  it('detects empty response as generic', () => {
    expect(isGenericResponse('')).toBe(true);
  });

  it('detects low-information response as generic', () => {
    expect(
      isGenericResponse(
        "I found some information but need more context. Could you be more specific about what you'd like to know?",
      ),
    ).toBe(true);
  });

  it('returns false for a meaningful response', () => {
    expect(isGenericResponse("Here's a quick recap of your recent meetings:")).toBe(false);
  });

  it('treats provisional planner text as generic', () => {
    expect(isGenericResponse('Now let me check runtime logs:')).toBe(true);
  });
});

describe('buildToolSummary', () => {
  it('summarizes meeting summaries when available', () => {
    const result = buildToolSummary([meetingSummaryToolCall]);

    expect(result).toContain('Netflix Parental Control Discussion');
    expect(result).toContain('This discussion focused on parental concerns');
  });

  it('summarizes Vercel billing results when available', () => {
    const result = buildToolSummary([vercelBillingToolCall]);

    expect(result).toContain('Total Vercel spend');
    expect(result).toContain('Top cost driver');
    expect(result).toContain('Highest-cost project');
  });

  it('surfaces task provider not-connected results', () => {
    const result = buildToolSummary([taskNotConnectedToolCall]);

    expect(result).toBe('I can help with that, but Linear or Jira isn\'t connected yet. Connect it and I\'ll continue.');
  });

  it('prefers available meeting data over a missing-integration prompt', () => {
    const meetingsCall: ToolCallData = {
      id: 'tool-5',
      toolName: 'getRecentMeetings',
      arguments: { limit: 5 },
      success: true,
      result: {
        type: 'meetings',
        meetings: [{ title: 'Sprint review' }, { title: 'Billing sync' }],
      },
    };

    const result = buildToolSummary([meetingsCall, taskNotConnectedToolCall]);

    expect(result).toContain('Sprint review');
    expect(result).not.toBe(
      "I can help with that, but Linear or Jira isn't connected yet. Connect it and I'll continue.",
    );
  });
});

describe('buildFallbackResponse', () => {
  it('prefers tool summary when data exists', () => {
    const result = buildFallbackResponse([meetingSummaryToolCall], false);

    expect(result).toContain('recent meetings');
  });

  it('returns service error message when tools failed', () => {
    const result = buildFallbackResponse([errorToolCall], true);

    expect(result).toBe(
      "I'm having trouble connecting to some services right now. Please try again in a moment.",
    );
  });

  it('prefers task provider connection guidance over generic fallback', () => {
    const result = buildFallbackResponse([taskNotConnectedToolCall], false);

    expect(result).toBe('I can help with that, but Linear or Jira isn\'t connected yet. Connect it and I\'ll continue.');
  });

  it('asks for a retry without blaming the user when results cannot be summarized', () => {
    expect(buildFallbackResponse([], false)).toBe(
      "I retrieved data for this request but couldn't turn it into a reliable answer. Please retry; you don't need to rephrase the request.",
    );
  });
});
