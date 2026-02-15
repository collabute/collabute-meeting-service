import type { ChatIntent } from './chat.types';

export interface ToolRoutingEvalCase {
  name: string;
  message: string;
  intent: ChatIntent;
  expectedTools: string[];
  notes?: string;
}

export const TOOL_ROUTING_EVALS: ToolRoutingEvalCase[] = [
  {
    name: 'Home AI catch me up',
    message: 'good good lets catch me up',
    intent: 'meeting',
    expectedTools: ['getRecentMeetings', 'getMeetingSummary'],
    notes: 'Should summarize recent meetings and key points.',
  },
  {
    name: 'Calendar overview',
    message: "what's on my calendar today",
    intent: 'calendar',
    expectedTools: ['getCalendarEventsForDate'],
  },
  {
    name: 'Task status',
    message: 'what are my overdue tasks',
    intent: 'task',
    expectedTools: ['getOverdueTasks'],
  },
  {
    name: 'Slack follow-up',
    message: 'any updates in #next about the demo',
    intent: 'slack',
    expectedTools: ['searchSlackMessages'],
  },
  {
    name: 'Feedback insights',
    message: 'what should we build next based on feedback',
    intent: 'insights',
    expectedTools: ['getProductInsights', 'getBuildRecommendations'],
  },
];
