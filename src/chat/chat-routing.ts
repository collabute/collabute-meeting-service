import type { ConversationScopeMemory } from './pending-disambiguation.types';
import { getScopedIntentHints } from './scope-memory';
import { isArtifactRequest, mayBeArtifactRequest } from './artifacts/artifact-intent';
import { type ChatIntent, TOOL_GROUPS } from './chat.types';
import { getInstantCasualResponse, isShortAcknowledgmentMessage } from './casual-guard';
import { FAST_CLASSIFY_MODEL } from '../common/constants';
import { FAST_REASONING_OPTIONS } from '../ai/openrouter-provider';
import type { ToolDefinition } from '../ai';
import {
  isConnectorToolName,
  isConnectorWriteToolName,
} from '../common/clients/mcp-connector-tools';
import type { RoutedMessagePlan, IntegrationMentionProvider } from './chat-service.types';
import { type BrowserCapability, matchBrowserIntent, BROWSER_TOOL_NAME_SET } from './client-tools';
import {
  chatRoutingMode,
  CORE_WARM_START_TOOLS,
  CORE_ROUTE_REASON,
  CORE_MAX_STEPS,
} from './chat-routing-mode';
import { getMutationToolsInPlan } from './tool-risk';
import { NOTIFY_USER_TOOL_NAME } from './notify-user-tool';
import type { ChatService } from './chat.service';

/**
 * Routing a turn to tools: intent signals and the LLM classifier, the
 * intent, core and browser routes, warm-start tool picks, and step budgets.
 * Split out of ChatService.
 */

// A form run is snapshot -> context lookups -> fill -> next, page after page.
export const BROWSER_INTENT_MAX_STEPS = 30;

/**
 * Read tools most open questions start with. An open "general" turn (no domain
 * signal) warm-starts only these, plus search_tools for the rest: it used to put
 * every tool's schema in the prompt, which made each model round slower to its
 * first token.
 */
export const CORE_READ_WARM_START_TOOLS = [
  'searchMeetings',
  'getRecentMeetings',
  'getMeetingSummary',
  'getUpcomingCalendarEvents',
  'searchCompanyBrain',
] as const;

export const EVENT_PREP_WARM_START_TOOLS = [
  'searchMeetings',
  'getRecentMeetings',
  'getMeetingSummary',
  'getMeetingTranscript',
  'getUpcomingCalendarEvents',
  'getCalendarEventsForDate',
  'addMeetingNote',
] as const;

export const CONFIRMATION_REQUIRED_TOOLS = new Set<string>([
  'prepareImplementTask',
  'prepareCreateSchedule',
  'prepareCreateCalendarEvent',
  'prepareUpdateCalendarEvent',
  'prepareDeleteCalendarEvent',
  'prepareCreateSchedulingLink',
  'prepareBookMeeting',
  'prepareCancelBooking',
  'prepareRescheduleBooking',
  'prepareCreateNotionPage',
  'prepareUpdateNotionPage',
  'prepareCompanyBrainIngestion',
  'prepareCompanyBrainCorrection',
  'prepareCompanyBrainRemoval',
  'confirmAction',
]);

export interface IntentSignalSet {
  hasVercel: boolean;
  hasGithub: boolean;
  hasPosthog: boolean;
  hasNotion: boolean;
  hasGmail: boolean;
  hasCalendar: boolean;
  hasTask: boolean;
  hasTaskMutation: boolean;
  hasCodeWork: boolean;
  hasTicketWrite: boolean;
  hasSlack: boolean;
  hasInsights: boolean;
  hasMeeting: boolean;
  hasOrgOverview: boolean;
  hasEventPrep: boolean;
  hasArtifact: boolean;
}

export function getIntentSignals(
  message: string,
  conversationScope: ConversationScopeMemory,
): IntentSignalSet {
  const normalized = message.toLowerCase();
  const has = (pattern: RegExp) => pattern.test(normalized);
  const hasTaskIdentifier = /\b[a-z][a-z0-9]+-\d+\b/i.test(message);
  const scopedHints = getScopedIntentHints(message, conversationScope);

  const hasSlackContext =
    has(/\bslack\b|\bchannel\b|\bthread\b|\bdm\b|#[a-z0-9_-]+/) ||
    (has(/\b(send|post|reply|search|check|look)\b/) &&
      has(/\bmessage(?:s)?\b|\bconversation(?:s)?\b/));

  return {
    hasVercel:
      conversationScope.vercel?.projectId !== undefined ||
      conversationScope.vercel?.teamId !== undefined ||
      conversationScope.vercel?.deploymentId !== undefined ||
      conversationScope.vercel?.logType !== undefined ||
      scopedHints.hasVercel ||
      has(
        /\bvercel\b|\bdeploy(?:ment)?s?\b|\bruntime\b|\bbuild logs?\b|\bbilling\b|\bcosts?\b|\bspend\b/,
      ),
    hasGithub: has(
      /\bgithub\b|\bgh\b|\bpull request\b|\bpull requests\b|\bprs?\b|\brepo(?:sitory|sitories)?\b|\bworkflow runs?\b|\bgithub actions\b/,
    ),
    hasPosthog:
      scopedHints.hasPosthog ||
      has(
        /\bposthog\b|\banalytics\b|\bfunnel\b|\bfunnels\b|\bdashboard\b|\bdashboards\b|\bhogql\b|\binsight\b|\binsights\b|\bweb analytics\b|\bllm costs?\b|\bsignup drop\b|\bsign\s*up drop\b|\bconversion\b|\bretention\b|\bcohort\b|\berror tracking\b/,
      ),
    // Negative lookahead avoids the common English "the notion of ..."
    hasNotion: has(/\bnotion\b(?!\s+(?:of|that)\b)|\bwiki page\b/),
    hasGmail: has(
      /\bgmail\b|\binbox\b|\bunread\b|\bemail\s+(?:thread|threads|message|messages|attachment|attachments)\b|\bemails?\s+(?:from|about|to|with|regarding|sent|received)\b|\b(?:in|from|on)\s+(?:his|her|their|my|the|an?|that|this)\s+emails?\b|\b(?:check|search|read|find|show|get|summarize|look\s+(?:up|for)|list|pull|open|latest|recent|new|my)\b[^.?!\n]{0,40}\b(?:emails?|mail|gmail|inbox)\b/,
    ),
    hasCalendar:
      scopedHints.hasCalendar ||
      has(
        /\bcalendar\b|\bschedule\b|\bupcoming\b|\bfree time\b|\bavailability\b|\btoday\b|\btomorrow\b|\byesterday\b|\bcalendly\b|\bcal\.com\b|\bicloud calendar\b|\bscheduling link\b|\bbooking link\b|\bbook (?:a|the) (?:meeting|call)\b/,
      ),
    hasTask:
      hasTaskIdentifier ||
      scopedHints.hasTask ||
      has(
        /\btask\b|\btasks\b|\btodo\b|\bissue\b|\blinear\b|\boverdue\b|\bpriority\b|\bassignee(?:s)?\b|\bproject status\b/,
      ),
    hasTaskMutation: has(
      /\b(create|add|update|assign|reassign|make|set up|build|implement|mark|close|complete|done|finish|move|rename|edit|change|status|fix|refactor|ship|typecheck|type-check)\b/,
    ),
    hasCodeWork: has(
      /\b(?:implement|refactor|typecheck|type-check|type check|open a pr|submit a pr|pull request|ship (?:it|this)|fix the|fix a|add (?:a |the )?(?:typecheck|ci|test)|write (?:the |a )?(?:pr|patch|fix))\b/,
    ),
    hasTicketWrite:
      has(/\b(?:create|update|assign|reassign|mark|close|bulk create)\b/) &&
      has(/\b(?:task|tasks|ticket|issue|todo|todos)\b/),
    hasSlack: hasSlackContext || scopedHints.hasSlack,
    hasInsights:
      scopedHints.hasInsights ||
      has(
        /\bfeedback\b|\binsights?\b|\busers?\b|\bcustomers?\b|\brecommend(?:ation|ations)?\b|\bwhat should we build\b/,
      ),
    hasMeeting:
      scopedHints.hasMeeting ||
      has(
        /\bmeeting\b|\bmeetings\b|\btranscript\b|\bsummary\b|\baction items?\b|\bnotes\b|\b(?:add|save|write|jot|put|leave|make)\b[^.?!\n]{0,60}\bnote\b|\brecap\b|\bwhat was discussed\b|\bdecid(?:e|ed|ing)\b|\bdecisions?\b|\bagreed\b|\bdiscussed\b|\btalked about\b|\bcompany brain\b|\bcompany memory\b|\bworkspace brain\b|\borganizational memory\b|\b(?:my|our)\s+memory\b/,
      ),
    hasOrgOverview: has(
      /\bwhat(?:'s|s| is)?\s+going\s+on\b|\bcatch\s+me\s+up\b|\bat\s+my\s+org\b|\bin\s+my\s+org\b|\bat\s+(?:the|our)\s+(?:org|organization|workspace|company)\b|\bin\s+(?:the|our)\s+(?:org|organization|workspace|company)\b|\bwork\s+today\b|\bstatus\s+of\s+(?:the\s+)?(?:org|organization|workspace|company)\b|\borg(?:anization)?\s+(?:status|overview|update)\b/,
    ),
    hasEventPrep: isEventPrepQuery(message),
    hasArtifact: isArtifactRequest(message),
  };
}

export async function inferIntentFromMessage(
  svc: ChatService,
  message: string,
  conversationScope: ConversationScopeMemory,
): Promise<{
  intent: ChatIntent;
  primaryIntent: ChatIntent;
  candidateIntents: ChatIntent[];
  maxSteps: number;
  routeReason: string;
  detail: string;
}> {
  const signals = getIntentSignals(message, conversationScope);
  const candidates: ChatIntent[] = [];
  const addCandidate = (intent: ChatIntent) => {
    if (!candidates.includes(intent)) {
      candidates.push(intent);
    }
  };

  if (signals.hasVercel) addCandidate('vercel');
  if (signals.hasGithub) addCandidate('github');
  if (signals.hasPosthog) addCandidate('posthog');
  if (signals.hasNotion) addCandidate('notion');
  if (signals.hasGmail && (!signals.hasTicketWrite || /\bgmail\b/i.test(message))) {
    addCandidate('gmail');
  }
  if (signals.hasCalendar) addCandidate('calendar');
  if (signals.hasTask || signals.hasCodeWork) addCandidate('task');
  if (signals.hasInsights) addCandidate('insights');
  if (signals.hasMeeting) addCandidate('meeting');
  // Last, so a named domain stays the fallback primary: "PDF of the pricing
  // meeting" warm-starts meeting tools and createArtifact together.
  if (signals.hasArtifact) addCandidate('artifact');

  // Broad org/workplace status questions should warm-start across domains
  // instead of collapsing into a single task-tool path.
  if (signals.hasOrgOverview) {
    addCandidate('meeting');
    addCandidate('calendar');
    addCandidate('task');
  }

  // "Prep me for 'Event Name'" never says meeting/calendar, so the LLM
  // classifier used to pick calendar CRUD and force serial search_tools.
  // Skip when a stronger domain already owns the query — otherwise
  // "Prep me for creating these Linear tasks" loses mutation tools.
  const eventPrepIsPrimary =
    signals.hasEventPrep && !hasExclusiveIntentThatBeatsEventPrep(signals, message);
  if (eventPrepIsPrimary) {
    addCandidate('meeting');
    addCandidate('calendar');
    addCandidate('task');
  }

  // Discover / meeting-card "try now" (follow-up reminder, pre-meeting brief)
  // used to hit the full 80-tool chat agent, then hang after getMeetingSummary
  // until the 4-minute stream abort. Keep it on the same briefing toolset as
  // event-prep and skip the classifier.
  const routinePreviewIsPrimary = isRoutinePreviewQuery(message) && !eventPrepIsPrimary;
  if (routinePreviewIsPrimary) {
    addCandidate('meeting');
    addCandidate('calendar');
    addCandidate('task');
  }

  let classified: { intent: ChatIntent } | undefined;
  const classify = async () => (classified ??= await classifyMessage(svc, message));

  // "Make a document of this meeting" isn't a sure file request, and the
  // meeting candidate alone used to skip the classifier, so in-meeting chats
  // never got createArtifact. Ask the classifier for these, but not for
  // task mutations ("create a task to write the report"): the task rule
  // decides those.
  if (
    candidates.length > 0 &&
    !signals.hasArtifact &&
    !(signals.hasTask && signals.hasTaskMutation) &&
    !eventPrepIsPrimary &&
    !routinePreviewIsPrimary &&
    mayBeArtifactRequest(message) &&
    (await classify()).intent === 'artifact'
  ) {
    addCandidate('artifact');
  }

  let primaryIntent: ChatIntent = 'general';
  let routeReason = 'fallback:general';

  if (eventPrepIsPrimary) {
    primaryIntent = 'meeting';
    routeReason = 'rule:event_prep';
  } else if (routinePreviewIsPrimary) {
    primaryIntent = 'meeting';
    routeReason = 'rule:routine_preview';
  } else if (signals.hasOrgOverview && candidates.length > 0) {
    primaryIntent = 'general';
    routeReason = 'rule:org_overview';
  } else if (signals.hasCodeWork && !signals.hasTicketWrite && candidates.includes('task')) {
    primaryIntent = 'task';
    routeReason = 'rule:code_work';
  } else if (
    candidates.length === 0 &&
    (getInstantCasualResponse(message, null) !== null || isShortAcknowledgmentMessage(message))
  ) {
    // "hi", "thanks", "ok": nothing to route, so don't wait ~0.8 s on the
    // classifier to learn that.
    primaryIntent = 'general';
    routeReason = 'rule:casual';
  } else if (candidates.length === 0) {
    primaryIntent = (await classify()).intent;
    routeReason = `llm_classifier:${primaryIntent}`;
  } else if (candidates.length === 1) {
    primaryIntent = candidates[0];
    routeReason = `rule:single_candidate:${primaryIntent}`;
    if (primaryIntent === 'task' && signals.hasTaskMutation) {
      routeReason = 'rule:task_mutation';
    }
  } else {
    const { intent: classifiedIntent } = await classify();
    const fallbackIntent =
      signals.hasTask && signals.hasTaskMutation && candidates.includes('task')
        ? 'task'
        : candidates[0];
    primaryIntent = candidates.includes(classifiedIntent) ? classifiedIntent : fallbackIntent;
    routeReason = `llm_classifier:${primaryIntent}`;
  }

  const intent = primaryIntent;
  const maxSteps = routinePreviewIsPrimary
    ? 3
    : intent === 'task'
      ? 8
      : // Multi-tool workflows (lookup, cross-check, prepare/create) need room
        // beyond a single tool round so the model finishes cleanly.
        intent === 'meeting' ||
          intent === 'calendar' ||
          intent === 'slack' ||
          intent === 'general' ||
          intent === 'vercel' ||
          intent === 'github' ||
          intent === 'posthog' ||
          intent === 'notion' ||
          intent === 'gmail' ||
          intent === 'web' ||
          intent === 'artifact' ||
          candidates.length > 1
        ? 6
        : 4;
  const detail =
    `intent=${intent}, primaryIntent=${primaryIntent}, routeReason=${routeReason}, ` +
    `candidates=${candidates.join('|') || 'none'}, maxSteps=${maxSteps}`;

  return {
    intent,
    primaryIntent,
    candidateIntents: candidates,
    maxSteps,
    routeReason,
    detail,
  };
}

/**
 * Intent Classification
 * Uses Fast LLM (GPT-5.4 Mini) to:
 * - Classify intent (calendar, meeting, task, slack, insights, general)
 * - Determine maxSteps based on complexity
 * Returns: { isCasual, intent, maxSteps }
 */
export async function classifyMessage(
  svc: ChatService,
  message: string,
): Promise<{ isCasual: boolean; intent: ChatIntent; maxSteps: number }> {
  const classifyPrompt = `Analyze this user message and respond with JSON:
{
  "isCasual": true/false,
  "intent": "calendar" | "meeting" | "task" | "vercel" | "github" | "posthog" | "notion" | "gmail" | "web" | "artifact" | "insights" | "general"
}

Rules:
- isCasual: true if it's a greeting (hey, hi, hello, wassup, what's up), acknowledgment (thanks, ok, sure), or casual chat (no work-related question)
- intent: Only classify if NOT casual. Categories:
  - calendar: Schedule, meetings today, upcoming events, free time, creating/changing calendar events, Calendly/Cal.com scheduling links and bookings
  - meeting: Meeting notes, transcripts, summaries, what was discussed, company-brain imports/search
  - task: Explicit tasks, todos, Linear issues, overdue items, priorities, assignees, project task status, or requests to create/update/assign/implement tasks, fix code, add CI/typecheck, refactor, ship a change, or open a PR. Do NOT use task for broad org/workplace catch-up questions.
  - vercel: Deployments, build logs, runtime logs, Vercel projects/teams, billing spend/cost analysis
  - github: GitHub repositories, issues, pull requests, code files, and GitHub Actions workflow runs
  - posthog: Product analytics, funnels, dashboards, insights, HogQL, web analytics, error tracking, LLM costs in PostHog
  - notion: Notion pages, docs, wikis, Notion databases; reading, creating, or updating Notion content
  - gmail: Searching or reading emails, Gmail inbox, threads, senders, or email attachments
  - web: Current events, news, public documentation, prices, people/contact lookup, or anything on the public internet outside the user's workspace
  - artifact: The user wants a file made: a PDF, Word document, HTML page, one-pager, report to download or print, poster, or an image/picture/illustration.
  - insights: Product feedback, user feedback, what to build, recommendations
  - general: Unclear, multiple categories, or broad org/workplace status questions such as "what's going on at my org", "catch me up", or "status of the workspace"
- Broad org overview / catch-me-up questions that could span meetings, calendar, and tasks must be classified as general, not task.
- If the user is explicitly asking to create, update, assign, or confirm a task, classify as task even when the task title or description mentions another domain such as Vercel, Slack, meetings, billing, deployments, APIs, or logs.
- Mentions of another domain inside task content describe what the task is about. They do not automatically make the request belong to that domain.
- If the user asks for a file or image to be made ("make me a PDF of…", "turn this into a doc", "draw…"), classify as artifact even when the content comes from meetings, tasks, or other domains.

Message: "${message}"

Respond with ONLY valid JSON:`;

  try {
    const response = await svc.aiService.generateChatText({
      model: FAST_CLASSIFY_MODEL,
      messages: [{ role: 'user', content: classifyPrompt }],
      // A one-word label needs no thinking; at the default effort this call
      // alone took ~3s before every unmatched request.
      providerOptions: FAST_REASONING_OPTIONS,
    });

    // Parse JSON response - handle markdown code blocks if present
    const trimmed = response.trim();
    // Extract JSON if wrapped in markdown code blocks
    const jsonMatch =
      trimmed.match(/```(?:json)?\s*(\{[\s\S]*\})\s*```/) || trimmed.match(/(\{[\s\S]*\})/);
    const jsonStr = jsonMatch ? jsonMatch[1] : trimmed;

    const parsed = JSON.parse(jsonStr) as {
      isCasual?: boolean;
      intent?: string;
    };

    const isCasual = parsed.isCasual === true;
    const intentStr = (parsed.intent || 'general').toLowerCase() as ChatIntent;
    const validIntents: ChatIntent[] = [
      'calendar',
      'meeting',
      'task',
      'vercel',
      'github',
      'posthog',
      'notion',
      'gmail',
      'web',
      'artifact',
      'insights',
      'general',
    ];

    const intent = validIntents.includes(intentStr) ? intentStr : 'general';
    const maxSteps =
      intent === 'task'
        ? 8
        : intent === 'meeting' ||
            intent === 'calendar' ||
            intent === 'general' ||
            intent === 'artifact' ||
            intent === 'vercel' ||
            intent === 'github' ||
            intent === 'posthog' ||
            intent === 'notion' ||
            intent === 'gmail' ||
            intent === 'web'
          ? 6
          : 4;

    svc.logger.debug(
      `[Chat] Classification: isCasual=${isCasual}, intent=${intent}, maxSteps=${maxSteps}`,
    );

    return { isCasual, intent, maxSteps };
  } catch (error) {
    svc.logger.warn(`Message classification failed: ${error}, falling back to general`);
    const isCasual = getInstantCasualResponse(message, null) !== null;
    return {
      isCasual,
      intent: 'general',
      maxSteps: 4,
    };
  }
}

export function pickToolsByNames(
  toolNames: string[],
  allTools: Record<string, ToolDefinition>,
): Record<string, ToolDefinition> {
  const picked: Record<string, ToolDefinition> = {};
  for (const toolName of toolNames) {
    const tool = allTools[toolName];
    if (tool) {
      picked[toolName] = tool;
    }
  }

  return picked;
}

export function getToolsForCandidateIntents(
  svc: ChatService,
  candidateIntents: ChatIntent[],
  primaryIntent: ChatIntent,
  allTools: Record<string, ToolDefinition>,
): Record<string, ToolDefinition> {
  // createArtifact forces long stream timeouts on the whole run, so only
  // artifact-intent runs get it. General runs keep the short stall timeouts.
  if (primaryIntent !== 'artifact' && !candidateIntents.includes('artifact')) {
    const { createArtifact: _artifactTool, ...rest } = allTools;
    allTools = rest;
  }
  if (candidateIntents.length <= 1) {
    return getToolsForIntent(svc, primaryIntent, allTools);
  }

  const eligibleToolNames = new Set<string>();
  for (const candidateIntent of candidateIntents) {
    const toolNames = TOOL_GROUPS[candidateIntent];
    if (!toolNames || toolNames.length === 0) {
      return allTools;
    }
    for (const toolName of toolNames) {
      eligibleToolNames.add(toolName);
    }
    if (candidateIntent === 'task') {
      for (const toolName of connectorToolNames(allTools)) eligibleToolNames.add(toolName);
    }
  }

  return svc.pickToolsByNames([...eligibleToolNames], allTools);
}

/**
 * Step 3: Filter Tools by Intent Type
 * Routes to specific tool groups based on intent:
 * - calendar: 2 tools
 * - meeting: 4 tools
 * - task: task/list/create/update flows
 * - insights: 6 tools
 * - general: all available tools
 */
export function getToolsForIntent(
  svc: ChatService,
  intent: ChatIntent,
  allTools: Record<string, ToolDefinition>,
): Record<string, ToolDefinition> {
  const toolNames = TOOL_GROUPS[intent];

  // If general or empty, return all tools
  if (!toolNames || toolNames.length === 0) {
    svc.logger.log(`[Chat] Intent: ${intent}, using all ${Object.keys(allTools).length} tools`);
    return allTools;
  }

  const filtered: Record<string, ToolDefinition> = {};
  for (const name of toolNames) {
    if (allTools[name]) {
      filtered[name] = allTools[name];
    }
  }
  // Tasks live in the user's Linear connector, so a task turn starts with its tools.
  if (intent === 'task') {
    for (const name of connectorToolNames(allTools)) filtered[name] = allTools[name];
  }

  svc.logger.log(
    `[Chat] Intent: ${intent}, using ${Object.keys(filtered).length} tools (${toolNames.join(', ')})`,
  );
  return filtered;
}

export function connectorToolNames(allTools: Record<string, ToolDefinition>): string[] {
  return Object.keys(allTools).filter((name) => isConnectorToolName(name));
}

export function shouldRequireToolCallForPlan(
  message: string,
  plan: Pick<RoutedMessagePlan, 'candidateIntents' | 'selectedTools'>,
  tools: Record<string, ToolDefinition>,
): boolean {
  if (/search slack,\s*meetings,\s*and tasks for/i.test(message)) {
    return true;
  }

  if (
    isCompanyBrainMutationQuery(message) &&
    plan.selectedTools.some(
      (toolName) =>
        toolName in tools &&
        [
          'prepareCompanyBrainIngestion',
          'prepareCompanyBrainCorrection',
          'prepareCompanyBrainRemoval',
        ].includes(toolName),
    )
  ) {
    return true;
  }

  if (!plan.candidateIntents.includes('task')) {
    return false;
  }

  const signals = getIntentSignals(message, {});
  if (!signals.hasTaskMutation) {
    return false;
  }

  // Without a Linear write tool, the only write left is prepareImplementTask,
  // which files a task for a coding agent. Force it only for code work.
  const hasConnectorWrite = plan.selectedTools.some(
    (toolName) => toolName in tools && isConnectorWriteToolName(toolName),
  );
  if (!hasConnectorWrite && !signals.hasCodeWork) {
    return false;
  }

  return plan.selectedTools.some(
    (toolName) => toolName in tools && CONFIRMATION_REQUIRED_TOOLS.has(toolName),
  );
}

export function isCompanyBrainMutationQuery(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    /\b(company brain|company memory|workspace brain|organizational memory|my memory|our memory)\b/.test(
      normalized,
    ) &&
    /\b(add|attach|remember|store|save|ingest|import|correct|replace|remove|delete|forget)\b/.test(
      normalized,
    )
  );
}

export function isCompanyBrainIngestionQuery(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    /\b(company brain|company memory|workspace brain|organizational memory|my memory|our memory)\b/.test(
      normalized,
    ) && /\b(add|attach|remember|store|save|ingest|import)\b/.test(normalized)
  );
}

export function isEventPrepQuery(message: string): boolean {
  return /\b(?:prep(?:are)? me for|brief me for|get me ready for)\b/i.test(message);
}

export function isRoutinePreviewQuery(message: string): boolean {
  const normalized = message.toLowerCase();
  const isTryNow =
    /\brun this once now\b/.test(normalized) &&
    /\bdo not create a schedule or routine\b/.test(normalized);
  return isTryNow || /\bthis is a follow-up reminder\b/.test(normalized);
}

export function shouldRestrictToWarmStart(_message: string, routeReason: string): boolean {
  return routeReason.startsWith('rule:routine_preview');
}

export function hasExclusiveIntentThatBeatsEventPrep(
  signals: IntentSignalSet,
  message: string,
): boolean {
  return (
    signals.hasVercel ||
    signals.hasGithub ||
    signals.hasPosthog ||
    signals.hasNotion ||
    signals.hasGmail ||
    signals.hasSlack ||
    signals.hasCodeWork ||
    signals.hasTaskMutation ||
    signals.hasOrgOverview ||
    signals.hasTicketWrite ||
    /\b(?:creating|adding|updating|assigning|implementing)\b/i.test(message) ||
    isCompanyBrainIngestionQuery(message)
  );
}

export async function planToolsForMessage(
  svc: ChatService,
  message: string,
  conversationScope: ConversationScopeMemory,
  allTools: Record<string, ToolDefinition>,
  mentionedIntegrations: IntegrationMentionProvider[] = [],
  browserCapability?: BrowserCapability,
  options: { coreRoutingAllowed?: boolean } = {},
): Promise<RoutedMessagePlan> {
  const browserPlan = browserCapability
    ? planBrowserRoute(
        svc,
        message,
        conversationScope,
        allTools,
        browserCapability,
        mentionedIntegrations,
      )
    : null;
  if (browserPlan) {
    return withNotifyUserWarmStart(browserPlan, allTools);
  }

  // Briefings keep their fixed toolsets; every other turn starts from the
  // core set when the model is trusted to pick its own tools.
  if (
    options.coreRoutingAllowed &&
    chatRoutingMode() === 'core' &&
    !isBriefingQuery(message, conversationScope)
  ) {
    return withNotifyUserWarmStart(planCoreRoute(allTools, mentionedIntegrations), allTools);
  }

  let { intent, primaryIntent, candidateIntents, maxSteps, routeReason, detail } =
    await inferIntentFromMessage(svc, message, conversationScope);
  const mentionedIntents = getMentionedIntents(mentionedIntegrations);

  if (mentionedIntents.length > 0) {
    const baseCandidates =
      candidateIntents.length > 0
        ? candidateIntents
        : primaryIntent !== 'general'
          ? [primaryIntent]
          : [];
    candidateIntents = mergeIntentCandidates(baseCandidates, mentionedIntents);
    if (primaryIntent === 'general' || baseCandidates.length === 0) {
      primaryIntent = mentionedIntents[0];
      intent = primaryIntent;
    }
    if (candidateIntents.length > 1 || primaryIntent === 'vercel' || primaryIntent === 'posthog') {
      maxSteps = Math.max(maxSteps, 4);
    }
    routeReason = `${routeReason}+provider_mentions:${mentionedIntegrations.join('|')}`;
    detail = `${detail}, mentionedIntegrations=${mentionedIntegrations.join('|')}`;
  }

  const eligibleTools = getToolsForCandidateIntents(svc, candidateIntents, primaryIntent, allTools);
  // Dynamic tool loading: the warm-start set is simply the candidate intents'
  // tool groups. We intentionally no longer run the LLM tool-picker or the
  // per-domain regex routing to pre-prune within a domain — the model expands
  // beyond the warm-start on demand via the search_tools/load_tools meta-tools,
  // so over-pruning here can no longer make a capability unreachable.
  const tools =
    isCompanyBrainIngestionQuery(message) && eligibleTools.prepareCompanyBrainIngestion
      ? svc.pickToolsByNames(['prepareCompanyBrainIngestion'], eligibleTools)
      : routeReason.startsWith('rule:event_prep') || routeReason.startsWith('rule:routine_preview')
        ? svc.pickToolsByNames(
            [
              ...EVENT_PREP_WARM_START_TOOLS,
              // Briefs read the user's Linear issues; they never change them.
              ...connectorToolNames(eligibleTools).filter(
                (name) => !isConnectorWriteToolName(name),
              ),
            ],
            eligibleTools,
          )
        : eligibleTools;
  const eligibleToolNames = Object.keys(tools);
  const openGeneral = primaryIntent === 'general' && candidateIntents.length === 0;
  const coreReadTools = CORE_READ_WARM_START_TOOLS.filter((name) => name in allTools);
  const selectedTools = openGeneral
    ? coreReadTools.filter((name) => name in tools)
    : eligibleToolNames;

  const mutationRiskSummary = getMutationToolsInPlan(selectedTools);

  return withNotifyUserWarmStart(
    {
      intent,
      primaryIntent,
      candidateIntents,
      maxSteps,
      routeReason,
      retryMode: 'none',
      eligibleToolNames,
      selectedTools,
      tools,
      detail:
        `${detail}, eligibleToolCount=${eligibleToolNames.length}, ` +
        `eligibleTools=${eligibleToolNames.join('|')}, ` +
        `toolCount=${selectedTools.length}, selectedTools=${selectedTools.join('|')}`,
      mutationRiskSummary,
    },
    allTools,
  );
}

/**
 * Event prep ("prep me for <event>") and routine previews, the two requests
 * that keep a fixed briefing toolset in every routing mode. Same test as the
 * rule:event_prep and rule:routine_preview routes in inferIntentFromMessage.
 */
export function isBriefingQuery(
  message: string,
  conversationScope: ConversationScopeMemory,
): boolean {
  if (isRoutinePreviewQuery(message)) return true;
  const signals = getIntentSignals(message, conversationScope);
  return signals.hasEventPrep && !hasExclusiveIntentThatBeatsEventPrep(signals, message);
}

/**
 * The plan for a turn in `core` routing mode: the same starting tools for
 * every message, plus the tools of any integration the user @-mentioned.
 * The message text is not read.
 */
export function planCoreRoute(
  allTools: Record<string, ToolDefinition>,
  mentionedIntegrations: IntegrationMentionProvider[],
): RoutedMessagePlan {
  const mentionedIntents = getMentionedIntents(mentionedIntegrations);
  const warmStart = new Set<string>(CORE_WARM_START_TOOLS);
  for (const intent of mentionedIntents) {
    for (const name of TOOL_GROUPS[intent] ?? []) warmStart.add(name);
    if (intent === 'task') {
      for (const name of connectorToolNames(allTools)) warmStart.add(name);
    }
  }
  // Runs that may message the user must not have to look for the tool
  // (withNotifyUserWarmStart leaves a plan alone once its tools include it).
  warmStart.add(NOTIFY_USER_TOOL_NAME);
  const selectedTools = [...warmStart].filter((name) => name in allTools);
  const eligibleToolNames = Object.keys(allTools);
  const routeReason =
    mentionedIntegrations.length > 0
      ? `${CORE_ROUTE_REASON}+provider_mentions:${mentionedIntegrations.join('|')}`
      : CORE_ROUTE_REASON;

  return {
    intent: 'general',
    primaryIntent: 'general',
    candidateIntents: mentionedIntents,
    maxSteps: CORE_MAX_STEPS,
    routeReason,
    retryMode: 'none',
    eligibleToolNames,
    selectedTools,
    tools: allTools,
    detail:
      `intent=general, primaryIntent=general, routeReason=${routeReason}, ` +
      `candidates=${mentionedIntents.join('|') || 'none'}, maxSteps=${CORE_MAX_STEPS}, ` +
      `eligibleToolCount=${eligibleToolNames.length}, ` +
      `toolCount=${selectedTools.length}, selectedTools=${selectedTools.join('|')}`,
    mutationRiskSummary: getMutationToolsInPlan(selectedTools),
  };
}

/**
 * notifyUser is only built for runs that may message the user (see
 * offersNotifyUser); when it is, it must not wait behind load_tools, on any
 * route, so its prompt section always comes with it.
 */
export function withNotifyUserWarmStart(
  plan: RoutedMessagePlan,
  allTools: Record<string, ToolDefinition>,
): RoutedMessagePlan {
  const notifyUserTool = allTools[NOTIFY_USER_TOOL_NAME];
  if (!notifyUserTool || plan.tools[NOTIFY_USER_TOOL_NAME]) return plan;
  const tools = { ...plan.tools, [NOTIFY_USER_TOOL_NAME]: notifyUserTool };
  const selectedTools = Object.keys(tools);
  return {
    ...plan,
    routeReason: `${plan.routeReason}+rule:notify_user`,
    eligibleToolNames: selectedTools,
    selectedTools,
    tools,
    detail: `${plan.detail}, notifyUser=warm_start`,
    mutationRiskSummary: getMutationToolsInPlan(selectedTools),
  };
}

/**
 * Browser agent routing. Runs before the regex/LLM router: when the desktop
 * has a browser and the message is about a page, form, or URL, the turn gets
 * the browser tools plus the context tools that answer form questions.
 * @-mentions and other integrations win unless the page is named explicitly.
 */
export function planBrowserRoute(
  svc: ChatService,
  message: string,
  conversationScope: ConversationScopeMemory,
  allTools: Record<string, ToolDefinition>,
  browserCapability: BrowserCapability,
  mentionedIntegrations: IntegrationMentionProvider[],
): RoutedMessagePlan | null {
  // Message text only: scoped hints from earlier turns must not veto a
  // browser follow-up.
  const signals = getIntentSignals(message, {});
  const hasOtherDomainSignal =
    signals.hasVercel ||
    signals.hasGithub ||
    signals.hasPosthog ||
    signals.hasNotion ||
    signals.hasGmail ||
    signals.hasCalendar ||
    signals.hasTask ||
    signals.hasSlack ||
    signals.hasMeeting ||
    signals.hasOrgOverview ||
    signals.hasEventPrep;
  const routeReason = matchBrowserIntent(message, browserCapability, {
    hasOtherDomainSignal,
    hasIntegrationMention: mentionedIntegrations.length > 0,
    lastIntentWasBrowser: conversationScope.lastIntent === 'browser',
  });
  if (!routeReason) {
    return null;
  }

  const tools = svc.pickToolsByNames(TOOL_GROUPS.browser, allTools);
  if (!Object.keys(tools).some((name) => BROWSER_TOOL_NAME_SET.has(name))) {
    return null;
  }
  const selectedTools = Object.keys(tools);
  return {
    intent: 'browser',
    primaryIntent: 'browser',
    candidateIntents: ['browser'],
    maxSteps: BROWSER_INTENT_MAX_STEPS,
    routeReason,
    retryMode: 'none',
    eligibleToolNames: selectedTools,
    selectedTools,
    tools,
    detail:
      `intent=browser, primaryIntent=browser, routeReason=${routeReason}, candidates=browser, ` +
      `maxSteps=${BROWSER_INTENT_MAX_STEPS}, eligibleToolCount=${selectedTools.length}, ` +
      `eligibleTools=${selectedTools.join('|')}, toolCount=${selectedTools.length}, ` +
      `selectedTools=${selectedTools.join('|')}`,
    mutationRiskSummary: getMutationToolsInPlan(selectedTools),
  };
}

export function getMentionedIntents(mentions: IntegrationMentionProvider[]): ChatIntent[] {
  const intents: ChatIntent[] = [];
  const add = (intent: ChatIntent) => {
    if (!intents.includes(intent)) intents.push(intent);
  };

  for (const mention of mentions) {
    switch (mention) {
      case 'google_calendar':
      case 'outlook_calendar':
      case 'caldav_calendar':
      case 'calendly':
      case 'calcom':
        add('calendar');
        break;
      case 'linear':
        add('task');
        break;
      case 'vercel':
        add('vercel');
        break;
      case 'posthog':
        add('posthog');
        break;
      case 'notion':
        add('notion');
        break;
      case 'github':
        add('github');
        break;
    }
  }

  return intents;
}

export function mergeIntentCandidates(base: ChatIntent[], additions: ChatIntent[]): ChatIntent[] {
  const merged: ChatIntent[] = [];
  for (const intent of [...base, ...additions]) {
    if (intent !== 'general' && !merged.includes(intent)) {
      merged.push(intent);
    }
  }
  return merged;
}

export function applyReplayIntentOverride(
  svc: ChatService,
  plan: RoutedMessagePlan,
  forcedIntent: ChatIntent,
  allTools: Record<string, ToolDefinition>,
): RoutedMessagePlan {
  const forcedTools = getToolsForIntent(svc, forcedIntent, allTools);
  const selectedTools = Object.keys(forcedTools);

  return {
    ...plan,
    intent: forcedIntent,
    primaryIntent: forcedIntent,
    candidateIntents: [forcedIntent],
    routeReason: `replay_intent_override:${forcedIntent}`,
    eligibleToolNames: selectedTools,
    selectedTools,
    tools: forcedTools,
    detail:
      `intent=${forcedIntent}, primaryIntent=${forcedIntent}, routeReason=replay_intent_override:${forcedIntent}, ` +
      `eligibleToolCount=${selectedTools.length}, eligibleTools=${selectedTools.join('|')}, ` +
      `toolCount=${selectedTools.length}, selectedTools=${selectedTools.join('|')}`,
    mutationRiskSummary: getMutationToolsInPlan(selectedTools),
  };
}

export function getUnavailableToolName(errorValue: unknown, toolName?: string): string | undefined {
  if (typeof errorValue !== 'string') {
    return undefined;
  }

  if (!/unavailable tool/i.test(errorValue)) {
    return undefined;
  }

  const matchedTool = errorValue.match(/unavailable tool ['"]([^'"]+)['"]/i)?.[1];
  return matchedTool || toolName;
}

export function resolveMaxStepsForMessage(
  message: string,
  intent: ChatIntent,
  defaultMaxSteps: number,
  tools: Record<string, ToolDefinition>,
): number {
  if (intent === 'posthog') {
    return Math.max(defaultMaxSteps, 4);
  }

  if (intent !== 'vercel') {
    return defaultMaxSteps;
  }

  const selectedToolNames = Object.keys(tools);
  const billingOnly =
    selectedToolNames.length > 0 &&
    selectedToolNames.every(
      (name) =>
        name === 'getVercelBillingCharges' ||
        name === 'summarizeVercelBilling' ||
        name === 'findVercelBillingOptimizationGaps',
    );

  if (billingOnly || isVercelBillingQuery(message)) {
    return Math.min(defaultMaxSteps, 3);
  }

  return defaultMaxSteps;
}

export function isVercelBillingQuery(message: string): boolean {
  return /billing|cost|usage|spend|charge|finops|invoice|cost\s+driver|primary\s+driver|optimi[sz]e\s+cost|cost\s+breakdown|reduce\s+spend|billing\s+gap|map\s+.*cost/i.test(
    message.toLowerCase(),
  );
}
