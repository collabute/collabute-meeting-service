export type EvidenceType =
  | 'memory'
  | 'tool_result'
  | 'scope_memory'
  | 'retrieval'
  | 'user_context'
  | 'decision';

export type EvidenceSource =
  | {
      kind: 'gateway_memory';
      query: string;
    }
  | {
      kind: 'tool';
      toolName: string;
      toolCallId: string;
    }
  | {
      kind: 'scope';
      key: string;
    }
  | {
      kind: 'retrieval';
      query: string;
      meetingId?: string;
    }
  | {
      kind: 'user';
      userId: string;
    };

export interface EvidenceItem {
  id: string;
  type: EvidenceType;
  source: EvidenceSource;
  content: string;
  confidence: number;
  timestamp: number;
  metadata: Record<string, unknown>;
}

export interface EvidenceCollection {
  items: EvidenceItem[];
  maxConfidence: number;
  totalTokens: number;
}
