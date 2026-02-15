import type { ToolCallData } from '../context-graph';
import {
  buildFallbackResponse,
  buildToolSummary,
  isGenericResponse,
} from './response-guard';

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
    expect(
      isGenericResponse("Here's a quick recap of your recent meetings:"),
    ).toBe(false);
  });
});

describe('buildToolSummary', () => {
  it('summarizes meeting summaries when available', () => {
    const result = buildToolSummary([meetingSummaryToolCall]);

    expect(result).toContain('Netflix Parental Control Discussion');
    expect(result).toContain('This discussion focused on parental concerns');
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
});
