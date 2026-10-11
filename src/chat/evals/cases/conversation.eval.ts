import type { EvalCase, ConversationEvalTurn } from '../eval.types';

const conversationCase = (
  id: string,
  name: string,
  turns: ConversationEvalTurn[],
  tags: string[] = [],
): EvalCase => ({
  id,
  name,
  category: 'conversation',
  input: {
    message: turns[0]?.input ?? name,
    turns,
  },
  expected: {},
  tags,
});

const turn = (
  input: string,
  expected: ConversationEvalTurn['expected'],
  scopePatch?: ConversationEvalTurn['scopePatch'],
): ConversationEvalTurn => ({
  input,
  expected,
  scopePatch,
});

export const CONVERSATION_EVAL_CASES: EvalCase[] = [
  conversationCase(
    'conversation-task-create-confirm-assign',
    'Task creation then confirm then assign',
    [
      turn("Create a task called Fix login bug", {
        intent: 'task',
        tools: ['prepareCreateTask'],
        confirmationRequired: true,
        artifactType: 'task_preview',
      }),
      {
        confirm: true,
        expected: {
          intent: 'task',
          tools: ['confirmAction'],
          artifactType: 'task_executed',
        },
      },
      turn('Great, now assign it to alex@example.com', {
        intent: 'task',
        tools: ['prepareAssignTask'],
        confirmationRequired: true,
        artifactType: 'task_preview',
      }),
    ],
    ['confirmation'],
  ),
  conversationCase(
    'conversation-vercel-project-disambiguation',
    'Vercel project disambiguation then deploy lookup',
    [
      turn('check the deploy', {
        intent: 'vercel',
        noTools: true,
        artifactType: 'disambiguation_prompt',
      }),
      {
        selection: {
          scope: 'vercel.project',
          optionId: 'proj_eval_1',
          optionLabel: 'collabute-web',
          metadata: {
            teamId: 'team_eval_1',
            projectId: 'proj_eval_1',
            projectName: 'collabute-web',
          },
        },
        expected: {
          intent: 'vercel',
          tools: ['listVercelDeployments'],
          artifactType: 'tool_result',
        },
      },
    ],
    ['disambiguation', 'vercel'],
  ),
  conversationCase(
    'conversation-task-follow-up-memory',
    'Task list then update first task by reference',
    [
      turn(
        'What are my overdue tasks?',
        {
          intent: 'task',
          tools: ['getOverdueTasks'],
          artifactType: 'tool_result',
        },
        {
          task: {
            taskId: 'task_eval_1',
            taskKey: 'SAH-1',
            taskTitle: 'Fix login bug',
          },
        },
      ),
      turn('Mark the first one as done', {
        intent: 'task',
        tools: ['prepareUpdateTask', 'confirmAction'],
        confirmationRequired: true,
        artifactType: 'task_preview',
      }),
    ],
    ['memory', 'task'],
  ),
  conversationCase(
    'conversation-vercel-scope-retention',
    'Vercel project scope retained across follow-up logs request',
    [
      turn(
        'Show me Vercel deployments for collabute-web',
        {
          intent: 'vercel',
          tools: ['listVercelDeployments'],
          artifactType: 'tool_result',
        },
        {
          vercel: {
            teamId: 'team_eval_1',
            projectId: 'proj_eval_1',
            projectName: 'collabute-web',
            deploymentId: 'dep_eval_1',
          },
        },
      ),
      turn("What about the latest one's runtime logs?", {
        intent: 'vercel',
        tools: ['getVercelRuntimeLogs'],
        artifactType: 'tool_result',
      }),
    ],
    ['scope', 'vercel'],
  ),
  conversationCase(
    'conversation-casual-interruption',
    'Casual interruption should not break later routing',
    [
      turn(
        'Show my tasks',
        {
          intent: 'task',
          tools: ['getMyTasks'],
          artifactType: 'tool_result',
        },
        {
          task: {
            taskId: 'task_eval_2',
            taskKey: 'SAH-2',
            taskTitle: 'Ship onboarding fixes',
          },
        },
      ),
      turn('thanks!', { intent: 'general' }),
      turn('Actually, also show my calendar', {
        intent: 'calendar',
        tools: ['getCalendarEventsForDate'],
        artifactType: 'tool_result',
      }),
    ],
    ['casual'],
  ),
  conversationCase(
    'conversation-slack-follow-up-reply',
    'Slack channel scope retained for follow-up reply',
    [
      turn(
        "What's happening in #deploys?",
        {
          intent: 'slack',
          tools: ['getSlackConversations'],
          artifactType: 'tool_result',
        },
        {
          slack: {
            channelId: 'C_DEPLOYS',
            channelName: '#deploys',
          },
        },
      ),
      turn('Reply there with the deployment update', {
        intent: 'slack',
        tools: ['prepareSendSlackMessage'],
        confirmationRequired: true,
        artifactType: 'slack_message_preview',
      }),
    ],
    ['slack', 'scope'],
  ),
  conversationCase(
    'conversation-task-create-cancel',
    'Task preview then cancellation',
    [
      turn('Create a task called Rotate credentials', {
        intent: 'task',
        tools: ['prepareCreateTask'],
        confirmationRequired: true,
        artifactType: 'task_preview',
      }),
      {
        confirm: false,
        expected: {
          intent: 'task',
          tools: ['confirmAction'],
          artifactType: 'task_cancelled',
        },
      },
    ],
    ['confirmation', 'cancel'],
  ),
  conversationCase(
    'conversation-meeting-to-task',
    'Meeting action items followed by task creation',
    [
      turn(
        'What action items came out of the planning meeting?',
        {
          intent: 'meeting',
          tools: ['getTaskSuggestions'],
          artifactType: 'tool_result',
        },
        {
          meeting: {
            meetingId: 'mtg_eval_1',
            meetingTitle: 'Planning meeting',
          },
        },
      ),
      turn('Create one for fixing onboarding', {
        intent: 'task',
        tools: ['prepareCreateTask'],
        confirmationRequired: true,
        artifactType: 'task_preview',
      }),
    ],
    ['meeting', 'task'],
  ),
  conversationCase(
    'conversation-insights-to-task',
    'Insights recommendation followed by task creation',
    [
      turn('What should we build next based on feedback?', {
        intent: 'insights',
        tools: ['getProductInsights', 'getBuildRecommendations'],
        artifactType: 'tool_result',
      }),
      turn('Create a task for the top recommendation', {
        intent: 'task',
        tools: ['prepareCreateTask'],
        confirmationRequired: true,
        artifactType: 'task_preview',
      }),
    ],
    ['insights', 'task'],
  ),
  conversationCase(
    'conversation-vercel-log-type-disambiguation',
    'Vercel log type disambiguation after project is known',
    [
      turn(
        'Show me Vercel deployments for collabute-web',
        {
          intent: 'vercel',
          tools: ['listVercelDeployments'],
          artifactType: 'tool_result',
        },
        {
          vercel: {
            teamId: 'team_eval_1',
            projectId: 'proj_eval_1',
            projectName: 'collabute-web',
          },
        },
      ),
      turn('Show logs for the latest deployment', {
        intent: 'vercel',
        noTools: true,
        artifactType: 'disambiguation_prompt',
      }),
      {
        selection: {
          scope: 'vercel.logType',
          optionId: 'build',
          optionLabel: 'Build logs',
          metadata: { logType: 'build' },
        },
        expected: {
          intent: 'vercel',
          tools: ['getVercelDeploymentBuildLogs'],
          artifactType: 'tool_result',
        },
      },
    ],
    ['disambiguation', 'vercel'],
  ),
  conversationCase(
    'conversation-mixed-task-to-slack',
    'Task creation confirmation followed by Slack post',
    [
      turn('Create a task called Announce beta launch', {
        intent: 'task',
        tools: ['prepareCreateTask'],
        confirmationRequired: true,
        artifactType: 'task_preview',
      }),
      {
        confirm: true,
        expected: {
          intent: 'task',
          tools: ['confirmAction'],
          artifactType: 'task_executed',
        },
      },
      turn('Now post it to Slack in #launches', {
        intent: ['task', 'slack'],
        tools: ['prepareSendSlackMessage'],
        confirmationRequired: true,
        artifactType: 'slack_message_preview',
      }),
    ],
    ['mixed', 'confirmation'],
  ),
];
