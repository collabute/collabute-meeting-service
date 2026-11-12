import {
  CONVERSATION_SCOPE_KEY_PREFIX,
  type ConversationScopeMemory,
} from './pending-disambiguation.types';
import {
  CONVERSATION_SCOPE_TTL_SECONDS,
  extractScopeTopics,
  mergeConversationScope,
} from './scope-memory';
import type { ChatIntent } from './chat.types';
import { asRecord, safeString } from './chat-record-utils';
import type { ChatService } from './chat.service';

/**
 * Conversation scope memory: what the chat is currently about (meeting,
 * calendar range, Vercel project, PostHog project...), kept in Redis per
 * conversation and patched from routing and tool results. Split out of
 * ChatService.
 */

export function getConversationScopeKey(conversationId: string): string {
  return `${CONVERSATION_SCOPE_KEY_PREFIX}${conversationId}`;
}

export async function getConversationScopeMemory(
  svc: ChatService,
  conversationId: string,
): Promise<ConversationScopeMemory> {
  if (!svc.redis.isAvailable()) return {};
  try {
    const data = await svc.redis.get(getConversationScopeKey(conversationId));
    if (!data) return {};
    const parsed = JSON.parse(data) as ConversationScopeMemory;
    return parsed ?? {};
  } catch {
    return {};
  }
}

export async function saveConversationScopeMemory(
  svc: ChatService,
  conversationId: string,
  scope: ConversationScopeMemory,
): Promise<void> {
  if (!svc.redis.isAvailable()) return;
  try {
    await svc.redis.set(
      getConversationScopeKey(conversationId),
      JSON.stringify(scope),
      CONVERSATION_SCOPE_TTL_SECONDS,
    );
  } catch (error) {
    svc.logger.warn(`Failed to save conversation scope memory: ${String(error)}`);
  }
}

export function hasScopePatch(patch: Partial<ConversationScopeMemory>): boolean {
  return Object.values(patch).some((value) => {
    if (value === undefined || value === null) {
      return false;
    }
    if (Array.isArray(value)) {
      return value.length > 0;
    }
    if (typeof value === 'object') {
      return Object.values(value).some(
        (nestedValue) => nestedValue !== undefined && nestedValue !== null && nestedValue !== '',
      );
    }
    return true;
  });
}

export function buildRouteScopePatch(
  message: string,
  primaryIntent: ChatIntent,
  selectedTools: string[],
): Partial<ConversationScopeMemory> {
  return {
    lastIntent: primaryIntent,
    lastToolCalls: selectedTools.slice(0, 8),
    topics: extractScopeTopics(message, primaryIntent),
  };
}

export async function mergeAndSaveConversationScope(
  svc: ChatService,
  conversationId: string,
  currentScope: ConversationScopeMemory,
  patch: Partial<ConversationScopeMemory>,
): Promise<ConversationScopeMemory> {
  if (!hasScopePatch(patch)) {
    return currentScope;
  }

  const nextScope = mergeConversationScope(currentScope, patch);
  await saveConversationScopeMemory(svc, conversationId, nextScope);
  return nextScope;
}

export function extractMeetingScope(
  value: unknown,
): ConversationScopeMemory['meeting'] | undefined {
  const meeting = asRecord(value);
  if (!meeting) {
    return undefined;
  }

  const meetingId = safeString(meeting.id);
  const meetingTitle = safeString(meeting.title);
  const meetingDate =
    safeString(meeting.actualStart) ??
    safeString(meeting.scheduledStart) ??
    safeString(meeting.createdAt) ??
    safeString(meeting.date);

  if (!meetingId && !meetingTitle && !meetingDate) {
    return undefined;
  }

  return {
    meetingId: meetingId ?? undefined,
    meetingTitle: meetingTitle ?? undefined,
    meetingDate: meetingDate ?? undefined,
  };
}

export function extractCalendarScope(
  value: unknown,
): ConversationScopeMemory['calendar'] | undefined {
  const event = asRecord(value);
  if (!event) {
    return undefined;
  }

  const eventId =
    safeString(event.id) ?? safeString(event.eventId) ?? safeString(event.externalEventId);
  const eventTitle = safeString(event.title);
  const eventDate = safeString(event.startTime) ?? safeString(event.date);

  if (!eventId && !eventTitle && !eventDate) {
    return undefined;
  }

  return {
    eventId: eventId ?? undefined,
    eventTitle: eventTitle ?? undefined,
    eventDate: eventDate ?? undefined,
  };
}

export function buildScopePatchFromToolResult(
  toolName: string,
  result: Record<string, unknown>,
): Partial<ConversationScopeMemory> {
  const resultType = safeString(result.type) ?? 'unknown';

  if (resultType === 'calendar_events') {
    const events = Array.isArray(result.events) ? result.events : [];
    return { calendar: extractCalendarScope(events[0]) };
  }

  if (resultType === 'calendar_event_preview') {
    return {
      calendar:
        extractCalendarScope(result.event) ?? extractCalendarScope(asRecord(result.currentValues)),
    };
  }

  if (resultType === 'meetings' || resultType === 'meeting_search') {
    const meetings = Array.isArray(result.meetings) ? result.meetings : [];
    return { meeting: extractMeetingScope(meetings[0]) };
  }

  if (resultType === 'meeting_summary') {
    return { meeting: extractMeetingScope(result.meeting) };
  }

  if (resultType === 'slack_message_preview') {
    const message = asRecord(result.message);
    return {
      slack: {
        channelId: safeString(message?.channelId) ?? safeString(result.channelId) ?? undefined,
        threadTs: safeString(message?.threadTs) ?? undefined,
      },
    };
  }

  if (resultType === 'slack_message_sent' || resultType === 'slack_send_message') {
    return {
      slack: {
        channelId: safeString(result.channelId) ?? undefined,
        threadTs: safeString(result.messageTs) ?? undefined,
      },
    };
  }

  if (resultType === 'vercel_project_selection') {
    const selectionKind = safeString(result.selectionKind);
    const project = asRecord(result.project);
    if (selectionKind === 'project_detail' && project) {
      return {
        vercel: {
          teamId: safeString(result.teamId) ?? undefined,
          projectId: safeString(project.id) ?? undefined,
          projectName: safeString(project.name) ?? undefined,
          deploymentUrl: safeString(project.latestDeploymentUrl) ?? undefined,
        },
      };
    }

    const projects = Array.isArray(result.projects) ? result.projects : [];
    if (selectionKind === 'project' && projects.length === 1) {
      const firstProject = asRecord(projects[0]);
      return {
        vercel: {
          teamId: safeString(result.teamId) ?? undefined,
          projectId: safeString(firstProject?.id) ?? undefined,
          projectName: safeString(firstProject?.name) ?? undefined,
          deploymentUrl: safeString(firstProject?.latestDeploymentUrl) ?? undefined,
        },
      };
    }
  }

  if (resultType === 'vercel_deployment_status') {
    const deployment = asRecord(result.deployment) ?? asRecord(result.latestDeployment);
    return {
      vercel: {
        teamId: safeString(result.teamId) ?? undefined,
        projectId: safeString(result.projectId) ?? safeString(deployment?.projectId) ?? undefined,
        deploymentId: safeString(deployment?.id) ?? undefined,
        deploymentUrl: safeString(deployment?.url) ?? undefined,
      },
    };
  }

  if (resultType === 'vercel_build_log_summary') {
    const idOrUrl = safeString(result.idOrUrl);
    return {
      vercel: {
        teamId: safeString(result.teamId) ?? undefined,
        deploymentId: idOrUrl && !idOrUrl.includes('.') ? idOrUrl : undefined,
        deploymentUrl: idOrUrl && idOrUrl.includes('.') ? idOrUrl : undefined,
        logType: 'build',
      },
    };
  }

  if (resultType === 'vercel_runtime_incident_summary') {
    const filters = asRecord(result.filters);
    return {
      vercel: {
        teamId: safeString(result.teamId) ?? undefined,
        projectId: safeString(result.projectId) ?? undefined,
        deploymentId: safeString(filters?.deploymentId) ?? undefined,
        logType: 'runtime',
      },
    };
  }

  if (toolName === 'fetchWorkspaceContext') {
    return {
      topics: Array.isArray(result.sources)
        ? (result.sources as unknown[])
            .map((source) => (typeof source === 'string' ? source.trim() : ''))
            .filter(Boolean)
            .slice(0, 5)
        : undefined,
    };
  }

  return {};
}
