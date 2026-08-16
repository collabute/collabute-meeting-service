import type { meetingDetectedActions } from '../../database/schema/meeting-detected-actions';
import type {
  DetectedAction, DetectedActionIntent, DetectedActionKind,
  DetectedActionRouting, DetectedActionStatus,
} from './detected-action.types';

type Row = typeof meetingDetectedActions.$inferSelect;

export function toWireDetectedAction(row: Row): DetectedAction {
  return {
    id: row.id,
    meetingId: row.meetingId,
    intent: row.intent as DetectedActionIntent,
    confidence: row.confidence,
    routing: row.routing as DetectedActionRouting,
    status: row.status as DetectedActionStatus,
    span: {
      segmentId: row.spanSegmentId,
      startTime: row.spanStartTime,
      endTime: row.spanEndTime,
      quote: row.spanQuote,
    },
    overviewRef: row.overviewRef,
    proposal: {
      kind: row.proposal.kind as DetectedActionKind,
      title: row.proposal.title,
      body: row.proposal.body ?? null,
      destination: row.proposal.destination ?? null,
      providerType: row.proposal.providerType ?? null,
      assigneeName: row.proposal.assigneeName ?? null,
      assigneeExternalId: row.proposal.assigneeExternalId ?? null,
      dueDate: row.proposal.dueDate ?? null,
      channel: row.proposal.channel ?? null,
      recipientName: row.proposal.recipientName ?? null,
      runAt: row.proposal.runAt ?? null,
      endTime: row.proposal.endTime ?? null,
      rrule: row.proposal.rrule ?? null,
      scheduleKind: row.proposal.scheduleKind ?? null,
      attendees: row.proposal.attendees ?? null,
    },
    suggestionId: row.suggestionId,
    fromLivePass: row.fromLivePass,
    createdAt: row.createdAt.toISOString(),
  };
}
