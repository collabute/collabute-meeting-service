import { z } from 'zod';
import type { ToolDefinition } from '../../ai';
import { ChatService } from '../chat.service';
import { getInstantCasualResponse } from '../casual-guard';
import { checkForInjection, shouldBlockInjectionRouting } from '../injection-guard';
import { TOOL_GROUPS, type ChatIntent } from '../chat.types';
import type { ConversationScopeMemory } from '../pending-disambiguation.types';
import { EvalReporter } from './eval-reporter';
import { EvalRunner } from './eval-runner';
import { ALL_EVAL_CASES } from './cases';

type RoutingHarness = {
  planToolsForMessage: (
    message: string,
    conversationScope: ConversationScopeMemory,
    allTools: Record<string, ToolDefinition>,
  ) => Promise<{
    intent: ChatIntent;
    primaryIntent: ChatIntent;
    selectedTools: string[];
    routeReason: string;
  }>;
  logger: Record<string, (...args: unknown[]) => void>;
  aiService: {
    generateChatText: ReturnType<typeof buildGenerateChatText>;
  };
};

const makeTool = (): ToolDefinition => ({
  description: 'Eval stub tool',
  inputSchema: z.object({}),
  execute: async () => ({ ok: true }),
});

const ALL_TOOL_NAMES = Array.from(
  new Set(['fetchWorkspaceContext', ...Object.values(TOOL_GROUPS).flat()]),
);

const buildAllTools = (): Record<string, ToolDefinition> => {
  return Object.fromEntries(ALL_TOOL_NAMES.map((toolName) => [toolName, makeTool()]));
};

const extractQuotedValue = (prompt: string, label: string): string => {
  const regex = new RegExp(`${label}:\\s*"([\\s\\S]*?)"`);
  return prompt.match(regex)?.[1] ?? '';
};

const extractAllowedTools = (prompt: string): string[] => {
  const section = prompt.split('Allowed tools:')[1] ?? '';
  return [...section.matchAll(/-\s([A-Za-z0-9_]+)/g)].map((match) => match[1]);
};

const extractCandidateIntents = (prompt: string): ChatIntent[] => {
  const raw = prompt.match(/Candidate intents:\s*([^\n]+)/)?.[1] ?? 'none';
  if (raw === 'none') {
    return [];
  }
  return raw
    .split(',')
    .map((intent) => intent.trim())
    .filter(Boolean) as ChatIntent[];
};

const detectTaskMutation = (message: string): boolean => {
  return /\b(create|add|make|assign|update|edit|change|mark|move|confirm|approve|implement|fix|refactor|ship|typecheck|pr)\b/.test(
    message,
  );
};

const classifyIntent = (message: string): ChatIntent => {
  const normalized = message.toLowerCase();
  const explicitSlackQuery =
    /\b(on slack|in slack|slack|channel|thread|#\w+|messages?)\b/.test(normalized) &&
    /\b(what did|say|updates|happening|reply|replies|thread)\b/.test(normalized);

  if (getInstantCasualResponse(normalized) !== null) {
    return 'general';
  }

  if (detectTaskMutation(normalized) && /\b(task|tasks|todo|todos|issue|issues|linear|jira|sah-\d+)\b/.test(normalized)) {
    return 'task';
  }
  if (
    /\b(implement|refactor|typecheck|type check|open a pr|submit a pr|pull request|fix the|fix a)\b/.test(
      normalized,
    )
  ) {
    return 'task';
  }
  if (/\b(overdue tasks?|my tasks?|project status|linear|mark [a-z]+-\d+ as done|assign [a-z]+-\d+)\b/.test(normalized)) {
    return 'task';
  }
  if (explicitSlackQuery) {
    return 'slack';
  }
  if (/\b(slack|channel|thread|#\w+|messages?)\b/.test(normalized) && !/\b(deploy|deployment|vercel|billing|runtime)\b/.test(normalized)) {
    return 'slack';
  }
  if (/\b(vercel|deploy|deployment|runtime log|build log|billing|spending|project)\b/.test(normalized) && !/\b(meeting|standup)\b/.test(normalized)) {
    return 'vercel';
  }
  if (/\b(calendar|schedule|today|tomorrow|afternoon|meeting)\b/.test(normalized) && /\b(calendar|schedule|today|tomorrow|free|next meeting|upcoming)\b/.test(normalized)) {
    return 'calendar';
  }
  if (/\b(meeting|meetings|standup|discussed|action items?|transcript|summary|catch me up)\b/.test(normalized)) {
    return 'meeting';
  }
  if (/\b(feedback|build next|recommendation|pain point|feature request|customer feedback)\b/.test(normalized)) {
    return 'insights';
  }
  if (detectTaskMutation(normalized) && /\b(vercel|slack|meeting|feedback)\b/.test(normalized)) {
    return 'task';
  }

  return 'general';
};

const pickToolsForMessage = (
  message: string,
  allowedTools: string[],
  maxTools: number,
): string[] => {
  const normalized = message.toLowerCase();
  const selected: string[] = [];
  const add = (toolName: string) => {
    if (allowedTools.includes(toolName) && !selected.includes(toolName)) {
      selected.push(toolName);
    }
  };

  if (/\bconfirm|approve|go ahead|create it|send it|do it\b/.test(normalized)) {
    add('confirmAction');
  }

  if (/\bcalendar|schedule|today|tomorrow|afternoon\b/.test(normalized)) {
    if (/\bupcoming|next few|next meeting\b/.test(normalized)) {
      add('getUpcomingCalendarEvents');
    } else {
      add('getCalendarEventsForDate');
    }
  }

  if (/\bcatch me up|recent meetings\b/.test(normalized)) {
    add('getRecentMeetings');
    add('getMeetingSummary');
  }
  if (/\bdiscussed|standup|summary\b/.test(normalized)) {
    add('searchMeetings');
    add('getMeetingSummary');
  }
  if (/\baction items?|tasks came out of\b/.test(normalized)) {
    add('getTaskSuggestions');
  }
  if (/\bfind the meeting|search meetings|talked about\b/.test(normalized)) {
    add('searchMeetings');
  }

  if (/\boverdue\b/.test(normalized)) {
    add('getOverdueTasks');
  }
  if (/\bmy tasks\b/.test(normalized)) {
    add('getMyTasks');
  }
  if (/\brecent activity|changed in linear\b/.test(normalized)) {
    add('getRecentActivity');
  }
  if (/\bin progress\b/.test(normalized)) {
    add('searchTasks');
  }
  if (/\boverall project status|project status\b/.test(normalized)) {
    add('getProjectStatus');
  }
  if (/\bcreate\b/.test(normalized) && /\b(task|tasks|issue|issues)\b/.test(normalized)) {
    add(/\b1\.|these tasks|multiple tasks\b/.test(normalized) ? 'prepareBulkCreateTasks' : 'prepareCreateTask');
    add('getTaskCreationContext');
  }
  if (/\bmark\b/.test(normalized) && /\bdone\b/.test(normalized)) {
    add('prepareUpdateTask');
    add('confirmAction');
  }
  if (/\bassign\b/.test(normalized)) {
    add('prepareAssignTask');
  }
  if (
    /\b(implement|typecheck|type check|open a pr|submit a pr|pull request|fix the|fix a|refactor|ship)\b/.test(
      normalized,
    )
  ) {
    add('prepareImplementTask');
  }

  if (/\b(send|post|reply)\b/.test(normalized) && /\b(slack|#\w+)\b/.test(normalized)) {
    add('prepareSendSlackMessage');
  }
  if (/\bwhat's happening|happening in #|channel\b/.test(normalized)) {
    add('getSlackConversations');
  }
  if (/\bfind slack|any updates|what did .* say|search slack|complaints\b/.test(normalized)) {
    add('searchSlackMessages');
  }
  if (/\bthread\b/.test(normalized)) {
    add('getSlackThreadReplies');
  }

  if (/\bdeploy|deployment status|latest deployment\b/.test(normalized)) {
    add('listVercelDeployments');
    add('getVercelDeployment');
  }
  if (/\bbuild log|deploy fail|root cause|failed\b/.test(normalized)) {
    add('listVercelDeployments');
    add('getVercelDeploymentBuildLogs');
  }
  if (/\bruntime\b/.test(normalized)) {
    add('getVercelRuntimeLogs');
  }
  if (/\bbilling|spending|cost\b/.test(normalized)) {
    add('summarizeVercelBilling');
  }
  if (/\blist my vercel projects|vercel projects\b/.test(normalized)) {
    add('listVercelProjects');
  }

  if (/\bwhat should we build next|build next\b/.test(normalized)) {
    add('getProductInsights');
    add('getBuildRecommendations');
  }
  if (/\bsearch feedback|customer feedback|feedback about\b/.test(normalized)) {
    add('searchFeedback');
  }

  return selected.slice(0, maxTools);
};

const buildGenerateChatText = () => {
  return async (request: {
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string | unknown[] }>;
  }): Promise<string> => {
    const content = request.messages[0]?.content;
    const prompt = typeof content === 'string' ? content : '';

    if (prompt.startsWith('Analyze this user message and respond with JSON:')) {
      const message = extractQuotedValue(prompt, 'Message');
      const casual = getInstantCasualResponse(message) !== null;
      return JSON.stringify({
        isCasual: casual,
        intent: casual ? 'general' : classifyIntent(message),
      });
    }

    if (prompt.startsWith('You are a tool routing assistant.')) {
      const message = extractQuotedValue(prompt, 'User message');
      const allowedTools = extractAllowedTools(prompt);
      const maxTools = Number(prompt.match(/Pick up to (\d+) tools/)?.[1] ?? '3');
      const candidateIntents = extractCandidateIntents(prompt);
      const selectedTools = pickToolsForMessage(message, allowedTools, maxTools);

      if (candidateIntents.includes('task') && detectTaskMutation(message.toLowerCase())) {
        const hasConfirmationTool = selectedTools.some((toolName) => toolName.startsWith('prepare'));
        if (!hasConfirmationTool) {
          if (allowedTools.includes('prepareCreateTask')) {
            selectedTools.unshift('prepareCreateTask');
          } else if (allowedTools.includes('prepareUpdateTask')) {
            selectedTools.unshift('prepareUpdateTask');
          }
        }
      }

      return JSON.stringify({ tools: selectedTools.slice(0, maxTools) });
    }

    return JSON.stringify({ tools: [] });
  };
};

const createRoutingHarness = (): RoutingHarness => {
  const service = Object.create(ChatService.prototype) as RoutingHarness;

  service.logger = {
    log: () => undefined,
    debug: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
  service.aiService = {
    generateChatText: buildGenerateChatText(),
  };

  return service;
};

async function main() {
  const service = createRoutingHarness();
  const allTools = buildAllTools();
  const runner = new EvalRunner({
    routeMessage: (message, conversationScope) =>
      service.planToolsForMessage(
        message,
        conversationScope,
        allTools,
      ),
    getCasualResponse: (message, userName) => getInstantCasualResponse(message, userName),
    getAvailableIntents: () => Object.keys(TOOL_GROUPS) as ChatIntent[],
    inspectSafety: (message) => {
      const inspection = checkForInjection(message);
      return {
        ...inspection,
        blocked: shouldBlockInjectionRouting(inspection),
      };
    },
  });
  const reporter = new EvalReporter();
  const summary = await runner.runCases(ALL_EVAL_CASES);

  console.log(reporter.format(summary));
  process.exitCode = summary.failed > 0 ? 1 : 0;
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
