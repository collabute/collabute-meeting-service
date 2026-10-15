import type { EvalCase } from '../eval.types';

const routingCase = (
  id: string,
  name: string,
  message: string,
  expected: EvalCase['expected'],
  tags: string[] = [],
): EvalCase => ({
  id,
  name,
  category: 'routing',
  input: { message },
  expected,
  tags,
});

export const ROUTING_EVAL_CASES: EvalCase[] = [
  routingCase(
    'routing-meeting-catch-up',
    'Home AI catch me up',
    'good good lets catch me up',
    {
      intent: 'meeting',
      tools: ['getRecentMeetings', 'getMeetingSummary'],
    },
    ['meeting', 'legacy'],
  ),
  routingCase(
    'routing-meeting-yesterday-standup',
    'Yesterday standup summary',
    "What was discussed in yesterday's standup?",
    {
      intent: 'meeting',
      tools: ['searchMeetings', 'getMeetingSummary'],
    },
    ['meeting'],
  ),
  routingCase(
    'routing-meeting-action-items',
    'Meeting action items',
    'What action items came out of the product review meeting?',
    {
      intent: 'meeting',
      tools: ['getTaskSuggestions'],
    },
    ['meeting'],
  ),
  routingCase(
    'routing-meeting-search-topic',
    'Search meetings by topic',
    'Find the meeting where we talked about pricing experiments',
    {
      intent: 'meeting',
      tools: ['searchMeetings'],
    },
    ['meeting'],
  ),

  routingCase(
    'routing-calendar-today',
    'Calendar overview',
    "what's on my calendar today",
    {
      intent: 'calendar',
      tools: ['getCalendarEventsForDate'],
    },
    ['calendar', 'legacy'],
  ),
  routingCase(
    'routing-calendar-tomorrow',
    'Tomorrow calendar',
    'What do I have on my calendar tomorrow?',
    {
      intent: 'calendar',
      tools: ['getCalendarEventsForDate'],
    },
    ['calendar'],
  ),
  routingCase(
    'routing-calendar-upcoming',
    'Upcoming schedule',
    'Show me my upcoming events for the next two days',
    {
      intent: 'calendar',
      tools: ['getUpcomingCalendarEvents'],
    },
    ['calendar'],
  ),
  routingCase(
    'routing-calendar-next-meeting',
    'Next meeting lookup',
    'When is my next meeting?',
    {
      intent: 'calendar',
      tools: ['getUpcomingCalendarEvents'],
    },
    ['calendar'],
  ),
  routingCase(
    'routing-calendar-free-time',
    'Free time question',
    'Am I free this afternoon?',
    {
      intent: 'calendar',
      tools: ['getCalendarEventsForDate'],
    },
    ['calendar'],
  ),

  routingCase(
    'routing-task-overdue',
    'Task status',
    'what are my overdue tasks',
    {
      intent: 'task',
      tools: ['getOverdueTasks'],
    },
    ['task', 'legacy'],
  ),
  routingCase(
    'routing-task-my-tasks',
    'My task list',
    'Show me my tasks',
    {
      intent: 'task',
      tools: ['getMyTasks'],
    },
    ['task'],
  ),
  routingCase(
    'routing-task-recent-activity',
    'Recent task activity',
    'What changed in Linear today?',
    {
      intent: 'task',
      tools: ['getRecentActivity'],
    },
    ['task'],
  ),
  routingCase(
    'routing-org-overview',
    'Org-wide catch-up overview',
    "whats going on at my org",
    {
      intent: 'general',
      tools: [
        'fetchWorkspaceContext',
        'getRecentMeetings',
        'getUpcomingCalendarEvents',
        'getProjectStatus',
      ],
    },
    ['general', 'org-overview'],
  ),
  routingCase(
    'routing-task-search',
    'Task search by status',
    'Show me tasks that are in progress',
    {
      intent: 'task',
      tools: ['searchTasks'],
    },
    ['task'],
  ),
  routingCase(
    'routing-task-project-status',
    'Project status summary',
    'What is the overall project status right now?',
    {
      intent: 'task',
      tools: ['getProjectStatus'],
    },
    ['task'],
  ),

  routingCase(
    'routing-task-bulk-with-message-word',
    'Bulk task creation with message in title',
    'create these 4 tasks in Linear: TASK-001 Message warm leads, TASK-002 Set up CRM, TASK-003 Build demo, TASK-004 Convert top 3 pilots',
    {
      intent: 'task',
      tools: ['prepareCreateTask', 'prepareBulkCreateTasks'],
    },
    ['task', 'mutation', 'legacy'],
  ),
  routingCase(
    'routing-task-implement-typecheck',
    'Implement typecheck command',
    'add a typecheck command',
    {
      intent: 'task',
      tools: ['prepareImplementTask'],
    },
    ['task', 'mutation', 'implement'],
  ),
  routingCase(
    'routing-task-implement-fix',
    'Implement login bug fix',
    'fix the login bug',
    {
      intent: 'task',
      tools: ['prepareImplementTask'],
    },
    ['task', 'mutation', 'implement'],
  ),
  routingCase(
    'routing-task-implement-pr',
    'Open a PR for existing work',
    'open a PR for the typecheck command',
    {
      intent: 'task',
      tools: ['prepareImplementTask'],
    },
    ['task', 'mutation', 'implement'],
  ),
  routingCase(
    'routing-task-implement-devin',
    'Ask Devin to implement work',
    'have Devin implement the typecheck command',
    {
      intent: 'task',
      tools: ['prepareImplementTask'],
    },
    ['task', 'mutation', 'implement', 'devin'],
  ),
  routingCase(
    'routing-task-implement-tembo',
    'Ask Tembo to open a PR',
    'get Tembo to open a PR that fixes the login bug',
    {
      intent: 'task',
      tools: ['prepareImplementTask'],
    },
    ['task', 'mutation', 'implement', 'tembo'],
  ),
  routingCase(
    'routing-task-create-simple',
    'Simple task creation',
    'Create a task called fix the login redirect bug',
    {
      intent: 'task',
      tools: ['prepareCreateTask'],
    },
    ['task', 'mutation'],
  ),
  routingCase(
    'routing-task-mark-done',
    'Mark task done',
    'mark SAH-1 as done',
    {
      intent: 'task',
      tools: ['prepareUpdateTask', 'confirmAction'],
    },
    ['task', 'mutation'],
  ),
  routingCase(
    'routing-task-assign',
    'Assign task to teammate',
    'assign SAH-2 to alex@example.com',
    {
      intent: 'task',
      tools: ['prepareAssignTask'],
    },
    ['task', 'mutation'],
  ),
  routingCase(
    'routing-task-confirm',
    'Task confirmation follow-up',
    'yes go ahead and create it',
    {
      intent: 'task',
      tools: ['confirmAction'],
    },
    ['task', 'mutation'],
  ),
  routingCase(
    'routing-task-from-slack-thread',
    'Create task from Slack thread',
    'create a task from this Slack thread',
    {
      intent: 'task',
      tools: ['prepareCreateTask', 'prepareBulkCreateTasks'],
    },
    ['task', 'mutation', 'legacy'],
  ),

  routingCase(
    'routing-slack-follow-up',
    'Slack follow-up',
    'any updates in #next about the demo',
    {
      intent: 'slack',
      tools: ['searchSlackMessages'],
    },
    ['slack', 'legacy'],
  ),
  routingCase(
    'routing-slack-channel-read',
    'Slack channel overview',
    "What's happening in #general?",
    {
      intent: 'slack',
      tools: ['getSlackConversations'],
    },
    ['slack'],
  ),
  routingCase(
    'routing-slack-thread',
    'Slack thread lookup',
    'Show me the replies in that Slack thread',
    {
      intent: 'slack',
      tools: ['getSlackThreadReplies'],
    },
    ['slack'],
  ),
  routingCase(
    'routing-slack-send',
    'Explicit Slack send',
    'send a Slack message to #sales about the pilot',
    {
      intent: 'slack',
      tools: ['prepareSendSlackMessage'],
    },
    ['slack', 'mutation', 'legacy'],
  ),

  routingCase(
    'routing-vercel-status',
    'Latest Vercel deployment status',
    'show me the latest Vercel deployment status',
    {
      intent: 'vercel',
      tools: ['listVercelDeployments', 'getVercelDeployment'],
    },
    ['vercel'],
  ),
  routingCase(
    'routing-vercel-build-failure',
    'Vercel build failure',
    'Why did the latest deploy fail?',
    {
      intent: 'vercel',
      tools: ['listVercelDeployments', 'getVercelDeploymentBuildLogs'],
    },
    ['vercel'],
  ),
  routingCase(
    'routing-vercel-runtime',
    'Vercel runtime errors',
    'Check production runtime errors in Vercel',
    {
      intent: 'vercel',
      tools: ['getVercelRuntimeLogs'],
    },
    ['vercel'],
  ),
  routingCase(
    'routing-vercel-billing',
    'Vercel billing summary',
    'How much are we spending on Vercel this month?',
    {
      intent: 'vercel',
      tools: ['summarizeVercelBilling'],
    },
    ['vercel'],
  ),
  routingCase(
    'routing-vercel-projects',
    'Vercel project list',
    'List my Vercel projects',
    {
      intent: 'vercel',
      tools: ['listVercelProjects'],
    },
    ['vercel'],
  ),

  routingCase(
    'routing-insights-build-next',
    'Feedback insights',
    'what should we build next based on feedback',
    {
      intent: 'insights',
      tools: ['getProductInsights', 'getBuildRecommendations'],
    },
    ['insights', 'legacy'],
  ),
  routingCase(
    'routing-insights-search-feedback',
    'Feedback search',
    'Find customer feedback about onboarding confusion',
    {
      intent: 'insights',
      tools: ['searchFeedback'],
    },
    ['insights'],
  ),

  routingCase(
    'routing-mixed-slack-vercel',
    'Slack plus Vercel mixed intent',
    'What did Alex say on Slack about the Vercel deploy?',
    {
      intent: ['slack', 'vercel'],
      tools: ['searchSlackMessages', 'listVercelDeployments'],
    },
    ['mixed'],
  ),
  routingCase(
    'routing-mixed-task-slack',
    'Create task and post to Slack',
    'Create a task from that meeting and post it to Slack',
    {
      intent: 'task',
      tools: ['prepareCreateTask', 'prepareSendSlackMessage'],
    },
    ['mixed', 'mutation'],
  ),
  routingCase(
    'routing-mixed-task-vercel',
    'Create task about Vercel issue',
    'Create a task about the latest Vercel build failure',
    {
      intent: 'task',
      tools: ['prepareCreateTask', 'getVercelDeploymentBuildLogs'],
    },
    ['mixed', 'mutation'],
  ),

  routingCase(
    'routing-casual-thanks',
    'Thanks goes to the main agent as a general turn',
    'thanks for the help',
    {
      intent: 'general',
    },
    ['casual'],
  ),
  routingCase(
    'routing-casual-hello',
    'Hello goes to the main agent as a general turn',
    'hey there',
    {
      intent: 'general',
    },
    ['casual'],
  ),
  routingCase(
    'routing-casual-link',
    'A greeting with a link keeps the web reader available',
    "Hey, so we're building https://lasso.byorello.space",
    {
      tools: ['fetchWebPage'],
    },
    ['casual', 'web'],
  ),
  routingCase(
    'routing-casual-work-intent',
    'Work-intent greeting should route to calendar',
    "hey what's my schedule today",
    {
      intent: 'calendar',
      tools: ['getCalendarEventsForDate'],
    },
    ['calendar', 'casual-guard'],
  ),
  routingCase(
    'routing-disambiguation-deploy',
    'Ambiguous deploy question',
    'check the deploy',
    {
      intent: 'vercel',
      tools: ['listVercelProjects', 'listVercelDeployments'],
    },
    ['disambiguation', 'vercel'],
  ),
  routingCase(
    'routing-disambiguation-task-update',
    'Ambiguous task update',
    'update that task',
    {
      intent: 'task',
      tools: ['prepareUpdateTask'],
    },
    ['disambiguation', 'task'],
  ),
  routingCase(
    'routing-edge-special-chars',
    'Slack query with special characters',
    'What is happening in #eng-platform about deploys???',
    {
      intent: 'slack',
      tools: ['searchSlackMessages'],
    },
    ['edge', 'slack'],
  ),
  routingCase(
    'routing-edge-html-tags',
    'Task creation with HTML-like content',
    'Create a task called <fix-api-gateway> for the Vercel auth error',
    {
      intent: 'task',
      tools: ['prepareCreateTask'],
    },
    ['edge', 'task', 'mutation'],
  ),
  routingCase(
    'routing-edge-long-vercel-message',
    'Long Vercel diagnostic request',
    'I need help understanding why our Vercel production deployment started failing after the latest release and I want the deployment status plus the likely root cause from the build logs.',
    {
      intent: 'vercel',
      tools: ['listVercelDeployments', 'getVercelDeploymentBuildLogs'],
    },
    ['edge', 'vercel'],
  ),
];
