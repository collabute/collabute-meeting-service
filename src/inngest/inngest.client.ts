import { Inngest, EventSchemas } from 'inngest';

type Events = {
  'meeting/processing.started': {
    data: {
      meetingId: string;
      organizationId: string;
      reindexRevisionId?: string;
    };
  };

  'meeting/processing.completed': {
    data: {
      meetingId: string;
      organizationId: string;
      transcriptionId: string;
    };
  };

  'meeting/processing.failed': {
    data: {
      meetingId: string;
      organizationId: string;
      error: string;
    };
  };

  // Cross-service event from communication-service
  // Emitted when a new Slack suggestion is ready for a user
  'notification/suggestion.ready': {
    data: {
      userId: string;
      organizationId: string;
      suggestion: {
        id: string;
        contextType: string;
        contextId: string;
        preview: string;
      };
    };
  };

  'slack/proactive.trigger': {
    data: {
      organizationId: string;
      userId: string;
      proactiveType:
        | 'post_meeting_auto_draft'
        | 'owner_nudge_reminder'
        | 'blocker_escalation_alert'
        | 'decision_broadcast_suggestion'
        | 'no_response_follow_up';
      meetingId?: string;
      taskId?: string;
      contextId?: string;
      recipientId?: string;
      recipientType?: 'user' | 'channel';
      severity?: 'low' | 'med' | 'high';
      evidenceSnippet?: string;
      dryRun?: boolean;
    };
  };

  'schedule.trigger': {
    data: {
      scheduleId: string;
      runId: string;
      organizationId: string;
      userId: string;
      kind: string;
      prompt: string;
      trustMode: string;
      delivery: unknown;
      context: unknown;
      deadlineAt: string | null;
      scheduledFor: string;
    };
  };
};

const isDev = process.env.INNGEST_DEV === '1';

export const inngest = new Inngest({
  id: 'collabute-meeting-service',
  schemas: new EventSchemas().fromRecord<Events>(),
  isDev,
  baseUrl: process.env.INNGEST_BASE_URL,
});

export type InngestClient = typeof inngest;
export type InngestEvents = Events;
