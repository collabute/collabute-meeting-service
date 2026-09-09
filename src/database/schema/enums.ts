import { pgEnum } from 'drizzle-orm/pg-core';

export const meetingSourceEnum = pgEnum('MeetingSource', ['MANUAL', 'GOOGLE_MEET', 'ZOOM']);

export const meetingStatusEnum = pgEnum('MeetingStatus', [
  'SCHEDULED',
  'IN_PROGRESS',
  'PROCESSING',
  'TRANSCRIPT_READY',
  'COMPLETED',
  'FAILED',
]);

export const taskStatusEnum = pgEnum('TaskStatus', [
  'PENDING',
  'IN_PROGRESS',
  'COMPLETED',
  'CANCELLED',
]);

export const taskPriorityEnum = pgEnum('TaskPriority', ['LOW', 'MEDIUM', 'HIGH', 'URGENT']);

export const notificationChannelEnum = pgEnum('NotificationChannel', [
  'SLACK_DM',
  'SLACK_CHANNEL',
  'EMAIL',
]);

export const notificationStatusEnum = pgEnum('NotificationStatus', [
  'PENDING',
  'SENT',
  'DELIVERED',
  'FAILED',
]);

export const emailLogStatusEnum = pgEnum('EmailLogStatus', ['PENDING', 'SENT', 'FAILED']);

export const audioChunkStatusEnum = pgEnum('AudioChunkStatus', [
  'RECEIVED',
  'PROCESSING',
  'TRANSCRIBED',
  'FAILED',
]);

export const linearSyncStatusEnum = pgEnum('LinearSyncStatus', ['PENDING', 'SYNCED', 'FAILED']);

// Task Provider enums (for multi-provider support)
export const taskProviderTypeEnum = pgEnum('TaskProviderType', [
  'LINEAR',
  'JIRA',
  'ASANA',
  'MONDAY',
  'COLLABUTE',
]);

export const normalizedTaskStatusEnum = pgEnum('NormalizedTaskStatus', [
  'BACKLOG',
  'TODO',
  'IN_PROGRESS',
  'IN_REVIEW',
  'DONE',
  'CANCELLED',
]);

export const normalizedTaskPriorityEnum = pgEnum('NormalizedTaskPriority', [
  'NONE',
  'LOW',
  'MEDIUM',
  'HIGH',
  'URGENT',
]);

export const suggestionTypeEnum = pgEnum('SuggestionType', [
  'CREATE_TASK',
  'UPDATE_TASK',
  'CHANGE_STATUS',
  'CHANGE_PRIORITY',
  'UPDATE_DUE_DATE',
  'ASSIGN_TASK',
  'ADD_COMMENT',
  'LINK_TASKS',
]);

export const suggestionStatusEnum = pgEnum('SuggestionStatus', [
  'PENDING',
  'APPROVED',
  'REJECTED',
  'EXPIRED',
  'EXECUTED',
  'FAILED',
]);

// User inbox notification types
export const userNotificationTypeEnum = pgEnum('UserNotificationType', [
  'TASK_APPROVED',
  'TASK_UPDATED',
  'TASK_CREATED',
  'MEETING_COMPLETED',
  'TRANSCRIPT_READY',
  'SYNC_COMPLETED',
  'MEETING_STARTING_SOON',
  'ACTION_ITEM_DETECTED',
  'TASK_COMMENTED',
  'TASK_DUE_SOON',
  'TASK_OVERDUE',
  'INTEGRATION_CONNECTED',
  'INTEGRATION_DISCONNECTED',
  'UPGRADE_REQUESTED',
]);

export const NOTIFICATION_CATEGORIES = [
  'MEETING_SUMMARY',
  'TICKET_UPDATE',
  'BLOCKER_ALERT',
  'INTEGRATIONS',
  'PRODUCT_TIPS',
] as const;

export const NOTIFICATION_DELIVERY_MODES = ['IMMEDIATE', 'BATCHED', 'OFF'] as const;

// Source type for notifications
export const notificationSourceTypeEnum = pgEnum('NotificationSourceType', [
  'MEETING',
  'SUGGESTION',
  'EXTERNAL_TASK',
  'SYSTEM',
]);

export const meetingQualityScoreEnum = pgEnum('MeetingQualityScore', [
  'productive',
  'moderate',
  'needs-attention',
]);

export const meetingModeEnum = pgEnum('MeetingMode', ['STANDARD', 'MEETING_ROOM']);

// Stable Collabute-owned meeting capture states. Provider/vendor status codes
// remain text columns so new Recall codes can be stored before normalization.
export const meetingCapturePlatformEnum = pgEnum('MeetingCapturePlatform', ['GOOGLE_MEET', 'ZOOM']);

export const meetingCapturePolicyModeEnum = pgEnum('MeetingCapturePolicyMode', [
  'DISABLED',
  'ASK_EACH',
  'HOSTED_ONLY',
  'SELECTED',
  'ALL_ELIGIBLE',
]);

export const meetingCapturePolicyScopeEnum = pgEnum('MeetingCapturePolicyScope', [
  'ORGANIZATION',
  'USER',
]);

// Capture selection and ownership are intentionally separate from bot policy.
// A surface preference chooses who records an occurrence; meetingCapturePolicyMode
// still controls whether a bot is eligible and what it may retain.
export const meetingCapturePreferredModeEnum = pgEnum('MeetingCapturePreferredMode', [
  'BOT',
  'LOCAL_SYSTEM_AUDIO',
  'DISABLED',
]);

export const meetingCaptureSurfaceEnum = pgEnum('MeetingCaptureSurface', [
  'WEB',
  'DESKTOP',
  'BROWSER_EXTENSION',
  'AUTOMATION',
  'LEGACY',
]);

export const meetingCaptureDecisionSourceEnum = pgEnum('MeetingCaptureDecisionSource', [
  'SURFACE_DEFAULT',
  'USER_PREFERENCE',
  'OCCURRENCE_OVERRIDE',
  'ORGANIZATION_POLICY',
  'LEGACY',
]);

export const meetingCaptureOwnerModeEnum = pgEnum('MeetingCaptureOwnerMode', [
  'BOT',
  'LOCAL_SYSTEM_AUDIO',
]);

export const meetingCaptureOwnershipStateEnum = pgEnum('MeetingCaptureOwnershipState', [
  'RESERVED',
  'CLAIMED',
  'ACTIVE',
  'RELEASING',
  'COMPLETED',
  'CANCELLED',
  'EXPIRED',
]);

export const meetingCaptureCommandTypeEnum = pgEnum('MeetingCaptureCommandType', [
  'PLAN',
  'CANCEL',
  'RETRY',
  'REJOIN',
  'RECONCILE',
  'DELETE_VENDOR_MEDIA',
]);

export const meetingCaptureCommandStatusEnum = pgEnum('MeetingCaptureCommandStatus', [
  'PENDING',
  'RETRY_PENDING',
  'PROCESSING',
  'SUCCEEDED',
  'DEAD_LETTERED',
  'CANCELLED',
]);

/** Durable, cross-instance work state for Recall transcript artifact ingestion. */
export const meetingCaptureTranscriptIngestionJobStatusEnum = pgEnum(
  'MeetingCaptureTranscriptIngestionJobStatus',
  ['PENDING', 'LEASED', 'COMPLETED', 'DEAD_LETTER'],
);

export const meetingCaptureTranscriptReindexEventStatusEnum = pgEnum(
  'MeetingCaptureTranscriptReindexEventStatus',
  ['PENDING', 'LEASED', 'COMPLETED', 'DEAD_LETTER'],
);

export const meetingProcessingReasonEnum = pgEnum('MeetingProcessingReason', [
  'MEETING_ENDED',
  'TRANSCRIPT_REINDEX',
  'RECOVERY',
]);

export const meetingProcessingOutboxStatusEnum = pgEnum('MeetingProcessingOutboxStatus', [
  'PENDING',
  'LEASED',
  'COMPLETED',
  'DEAD_LETTER',
]);

/**
 * Server-only authority material for a BOT ownership generation. The
 * capability itself is encrypted; this state only controls whether a worker
 * may attempt to unwrap it after re-reading the ownership fence.
 */
export const meetingCaptureBotAuthorityStatusEnum = pgEnum('MeetingCaptureBotAuthorityStatus', [
  'ISSUED',
  'REVOKED',
]);

export const meetingCaptureCommandTargetKindEnum = pgEnum('MeetingCaptureCommandTargetKind', [
  'MANUAL',
  'CALENDAR',
  'SESSION',
  'GLOBAL',
]);

export const meetingCaptureCommandActorKindEnum = pgEnum('MeetingCaptureCommandActorKind', [
  'SYSTEM',
  'USER',
]);

export const meetingCaptureConsentActionEnum = pgEnum('MeetingCaptureConsentAction', [
  'GRANTED',
  'REVOKED',
]);

export const meetingCaptureSessionStatusEnum = pgEnum('MeetingCaptureSessionStatus', [
  'REQUESTED',
  'SCHEDULED',
  'DISPATCHING',
  'ACTIVE',
  'PROCESSING',
  'COMPLETED',
  'PARTIAL',
  'CANCEL_REQUESTED',
  'CANCELLED',
  'FAILED',
]);

export const meetingCaptureAttemptStatusEnum = pgEnum('MeetingCaptureAttemptStatus', [
  'CREATED',
  'JOINING',
  'WAITING_ROOM',
  'IN_CALL_NOT_RECORDING',
  'RECORDING_PERMISSION_ALLOWED',
  'RECORDING',
  'CALL_ENDED',
  'DONE',
  'FAILED',
  'UNKNOWN',
]);

export const meetingCaptureArtifactTypeEnum = pgEnum('MeetingCaptureArtifactType', [
  'TRANSCRIPT',
  'AUDIO_MIXED',
  'VIDEO_MIXED',
  'PARTICIPANT_EVENTS',
  'UNKNOWN',
]);

export const meetingCaptureArtifactStatusEnum = pgEnum('MeetingCaptureArtifactStatus', [
  'PENDING',
  'PROCESSING',
  'AVAILABLE',
  'FAILED',
  'DELETED',
  'UNKNOWN',
]);

export const meetingCaptureParticipantEmailSourceEnum = pgEnum(
  'MeetingCaptureParticipantEmailSource',
  ['RECALL_IDENTIFICATION', 'CALENDAR_EXACT', 'USER_OVERRIDE', 'NONE'],
);

export const meetingCaptureParticipantEventTypeEnum = pgEnum('MeetingCaptureParticipantEventType', [
  'JOIN',
  'LEAVE',
  'UPDATE',
]);

export const meetingCaptureTranscriptRevisionStatusEnum = pgEnum(
  'MeetingCaptureTranscriptRevisionStatus',
  ['PENDING', 'DOWNLOADED', 'PARSED', 'CANONICAL', 'SUPERSEDED', 'FAILED'],
);

export const meetingCaptureAttributionSourceEnum = pgEnum('MeetingCaptureAttributionSource', [
  'RECALL_IDENTIFICATION',
  'PROVIDER_PARTICIPANT_ID',
  'CALENDAR_EXACT',
  'USER_OVERRIDE',
  'SPEAKER_CLUSTER',
  'UNKNOWN',
  'NONE',
]);

export const meetingCaptureWebhookStatusEnum = pgEnum('MeetingCaptureWebhookStatus', [
  'RECEIVED',
  'PROCESSING',
  'PROCESSED',
  'FAILED',
  'IGNORED',
]);

export const meetingNoteStatusEnum = pgEnum('MeetingNoteStatus', ['DRAFT', 'READY', 'FAILED']);

export const transcriptionSourceEnum = pgEnum('TranscriptionSource', [
  'LEGACY',
  'LIVE_STT',
  'RECALL_CANONICAL',
  'UPLOAD',
]);

export const triageTierEnum = pgEnum('TriageTier', ['critical', 'should-do', 'nice-to-have']);

export const referralStatusEnum = pgEnum('ReferralStatus', [
  'PENDING',
  'ONBOARDED',
  'CONVERTED',
  'EXPIRED',
]);

export const creditTransactionTypeEnum = pgEnum('CreditTransactionType', [
  'REFERRAL_SIGNUP',
  'REFERRAL_CONVERSION',
  'INVITEE_BONUS',
  'MANUAL_ADJUSTMENT',
  'CREDIT_USED',
  'CREDIT_EXPIRED',
]);

// TypeScript types from enums
export type MeetingSource = (typeof meetingSourceEnum.enumValues)[number];
export type MeetingStatus = (typeof meetingStatusEnum.enumValues)[number];
export type TaskStatus = (typeof taskStatusEnum.enumValues)[number];
export type TaskPriority = (typeof taskPriorityEnum.enumValues)[number];
export type NotificationChannel = (typeof notificationChannelEnum.enumValues)[number];
export type NotificationStatus = (typeof notificationStatusEnum.enumValues)[number];
export type EmailLogStatus = (typeof emailLogStatusEnum.enumValues)[number];
export type AudioChunkStatus = (typeof audioChunkStatusEnum.enumValues)[number];
export type LinearSyncStatus = (typeof linearSyncStatusEnum.enumValues)[number];
export type TaskProviderType = (typeof taskProviderTypeEnum.enumValues)[number];
export type NormalizedTaskStatus = (typeof normalizedTaskStatusEnum.enumValues)[number];
export type NormalizedTaskPriority = (typeof normalizedTaskPriorityEnum.enumValues)[number];
export type SuggestionType = (typeof suggestionTypeEnum.enumValues)[number];
export type SuggestionStatus = (typeof suggestionStatusEnum.enumValues)[number];
export type UserNotificationType = (typeof userNotificationTypeEnum.enumValues)[number];
export type NotificationSourceType = (typeof notificationSourceTypeEnum.enumValues)[number];
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];
export type NotificationDeliveryMode = (typeof NOTIFICATION_DELIVERY_MODES)[number];
export type MeetingQualityScore = (typeof meetingQualityScoreEnum.enumValues)[number];
export type MeetingMode = (typeof meetingModeEnum.enumValues)[number];
export type MeetingCapturePlatform = (typeof meetingCapturePlatformEnum.enumValues)[number];
export type MeetingCapturePolicyMode = (typeof meetingCapturePolicyModeEnum.enumValues)[number];
export type MeetingCapturePolicyScope = (typeof meetingCapturePolicyScopeEnum.enumValues)[number];
export type MeetingCapturePreferredMode =
  (typeof meetingCapturePreferredModeEnum.enumValues)[number];
export type MeetingCaptureSurface = (typeof meetingCaptureSurfaceEnum.enumValues)[number];
export type MeetingCaptureDecisionSource =
  (typeof meetingCaptureDecisionSourceEnum.enumValues)[number];
export type MeetingCaptureOwnerMode = (typeof meetingCaptureOwnerModeEnum.enumValues)[number];
export type MeetingCaptureOwnershipState =
  (typeof meetingCaptureOwnershipStateEnum.enumValues)[number];
export type MeetingCaptureCommandType = (typeof meetingCaptureCommandTypeEnum.enumValues)[number];
export type MeetingCaptureCommandStatus =
  (typeof meetingCaptureCommandStatusEnum.enumValues)[number];

export type MeetingCaptureTranscriptIngestionJobStatus =
  (typeof meetingCaptureTranscriptIngestionJobStatusEnum.enumValues)[number];
export type MeetingProcessingReason = (typeof meetingProcessingReasonEnum.enumValues)[number];
export type MeetingProcessingOutboxStatus =
  (typeof meetingProcessingOutboxStatusEnum.enumValues)[number];
export type MeetingCaptureCommandTargetKind =
  (typeof meetingCaptureCommandTargetKindEnum.enumValues)[number];
export type MeetingCaptureCommandActorKind =
  (typeof meetingCaptureCommandActorKindEnum.enumValues)[number];
export type MeetingCaptureConsentAction =
  (typeof meetingCaptureConsentActionEnum.enumValues)[number];
export type MeetingCaptureSessionStatus =
  (typeof meetingCaptureSessionStatusEnum.enumValues)[number];
export type MeetingCaptureAttemptStatus =
  (typeof meetingCaptureAttemptStatusEnum.enumValues)[number];
export type MeetingCaptureArtifactType = (typeof meetingCaptureArtifactTypeEnum.enumValues)[number];
export type MeetingCaptureArtifactStatus =
  (typeof meetingCaptureArtifactStatusEnum.enumValues)[number];
export type MeetingCaptureWebhookStatus =
  (typeof meetingCaptureWebhookStatusEnum.enumValues)[number];
export type MeetingNoteStatus = (typeof meetingNoteStatusEnum.enumValues)[number];
export type TranscriptionSource = (typeof transcriptionSourceEnum.enumValues)[number];
export type TriageTier = (typeof triageTierEnum.enumValues)[number];
export type ReferralStatus = (typeof referralStatusEnum.enumValues)[number];
export type CreditTransactionType = (typeof creditTransactionTypeEnum.enumValues)[number];
