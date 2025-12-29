export interface MeetingProcessingData {
  meetingId: string;
  organizationId: string;
}

export interface MeetingProcessingResult {
  meetingId: string;
  transcriptionId: string | null;
  status: 'completed' | 'failed';
  error?: string;
}
