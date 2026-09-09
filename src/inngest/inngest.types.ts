export type MeetingProcessingData = {
  meetingId: string;
  organizationId: string;
  processingGeneration?: number;
  /**
   * Opaque canonical-transcript revision routing key used only to select
   * reindex behavior. Delivery idempotency is processing-generation scoped.
   */
  reindexRevisionId?: string;
};

export type MeetingProcessingResult = {
  meetingId: string;
  transcriptionId: string | null;
  status: 'completed' | 'failed' | 'superseded';
  error?: string;
};
