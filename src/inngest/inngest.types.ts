export interface MeetingProcessingData {
  meetingId: string;
  organizationId: string;
  /**
   * Opaque canonical-transcript revision routing key.  This makes durable
   * reindex delivery idempotent per revision rather than accidentally
   * suppressing a newer canonical transcript for the same meeting.
   */
  reindexRevisionId?: string;
}

export interface MeetingProcessingResult {
  meetingId: string;
  transcriptionId: string | null;
  status: 'completed' | 'failed';
  error?: string;
}
