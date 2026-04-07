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
    name: 'Bulk task creation with message in title',
    message:
      'create these 4 tasks in Linear: TASK-001 Message warm leads, TASK-002 Set up CRM, TASK-003 Build demo, TASK-004 Convert top 3 pilots',
    intent: 'task',
    expectedTools: ['prepareCreateTask', 'prepareBulkCreateTasks'],
    notes: 'Should never route to Slack-only tools because of the word "message" in task content.',
  },
  {
    name: 'Slack follow-up',
    message: 'any updates in #next about the demo',
    intent: 'slack',
    expectedTools: ['searchSlackMessages'],
  },
  {
    name: 'Explicit Slack send',
    message: 'send a Slack message to #sales about the pilot',
    intent: 'slack',
    expectedTools: ['sendSlackMessage'],
  },
  {
    name: 'Create task from Slack thread',
    message: 'create a task from this Slack thread',
    intent: 'task',
    expectedTools: ['prepareCreateTask', 'prepareBulkCreateTasks'],
    notes: 'Mixed-domain request should still keep task mutation tools available.',
  },
  {
    name: 'Feedback insights',
    message: 'what should we build next based on feedback',
    intent: 'insights',
    expectedTools: ['getProductInsights', 'getBuildRecommendations'],
  },
];
