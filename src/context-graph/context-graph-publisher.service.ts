import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../redis/redis.service';

const CONTEXT_GRAPH_CHANNEL = 'context-graph-events';

export interface TranscriptSegmentData {
  id: string;
  text: string;
  speakerLabel?: string;
  speakerId?: string;
  startTime: number;
  endTime: number;
}

export interface MeetingCompletedEventData {
  meetingId: string;
  organizationId: string;
  title: string;
  summary?: string;
  embedding?: number[];
  startTime: string;
  endTime: string;
  participantIds: string[];
  transcriptSegments?: TranscriptSegmentData[];
}

export interface DecisionExtractedEventData {
  id: string;
  organizationId: string;
  title: string;
  description: string;
  decisionType: 'technical' | 'process' | 'resource' | 'strategic';
  confidence: number;
  embedding?: number[];
  sourceType: 'meeting' | 'slack' | 'manual';
  sourceId: string;
  madeByUserId?: string;
  agreedByUserIds?: string[];
  topicIds?: string[];
  sourceQuote?: string;
  sourceSegmentId?: string;
  sourceStartTime?: number;
  sourceEndTime?: number;
}

export interface ToolCallData {
  id: string;
  toolName: string;
  arguments: Record<string, unknown>;
  result?: Record<string, unknown>;
  duration?: number;
  success: boolean;
}

export interface ContextSourceRef {
  type:
    | 'meeting'
    | 'task'
    | 'conversation'
    | 'decision'
    | 'feedback'
    | 'insight'
    | 'recommendation';
  id: string;
}

export interface ChatCompletedEventData {
  traceId: string;
  conversationId: string;
  userId: string;
  organizationId: string;
  model: string;
  input: string;
  output: string;
  inputTokens?: number;
  outputTokens?: number;
  duration?: number;
  toolCalls: ToolCallData[];
  contextSources: ContextSourceRef[];
}

export interface TopicData {
  id: string;
  name: string;
  description: string;
  embedding: number[];
}

export interface TopicExtractedEventData {
  topics: TopicData[];
  meetingId: string;
  organizationId: string;
}

export interface BlockerSignalEventData {
  id: string;
  organizationId: string;
  title: string;
  description: string;
  severity: 'low' | 'medium' | 'high' | 'urgent';
  sourceType: 'meeting' | 'task' | 'decision';
  sourceId: string;
  detectedBy?: string;
  evidenceSnippet?: string;
}

export interface DecisionRequestEventData {
  id: string;
  organizationId: string;
  title: string;
  question: string;
  sourceMeetingId?: string;
  sourceDecisionId?: string;
  requestedByUserId?: string;
  requestedByName?: string;
}

@Injectable()
export class ContextGraphPublisherService {
  private readonly logger = new Logger(ContextGraphPublisherService.name);

  constructor(private readonly redis: RedisService) {}

  async publishMeetingCompleted(data: MeetingCompletedEventData): Promise<void> {
    await this.publish({
      type: 'meeting.completed',
      timestamp: new Date().toISOString(),
      data,
    });
  }

  async publishDecisionExtracted(data: DecisionExtractedEventData): Promise<void> {
    await this.publish({
      type: 'decision.extracted',
      timestamp: new Date().toISOString(),
      data,
    });
  }

  async publishChatCompleted(data: ChatCompletedEventData): Promise<void> {
    await this.publish({
      type: 'chat.completed',
      timestamp: new Date().toISOString(),
      data,
    });
  }

  async publishTopicExtracted(data: TopicExtractedEventData): Promise<void> {
    await this.publish({
      type: 'topic.extracted',
      timestamp: new Date().toISOString(),
      data,
    });
  }

  async publishBlockerSignal(data: BlockerSignalEventData): Promise<void> {
    await this.publish({
      type: 'blocker.signal',
      timestamp: new Date().toISOString(),
      data,
    });
  }

  async publishDecisionRequest(data: DecisionRequestEventData): Promise<void> {
    await this.publish({
      type: 'decision.requested',
      timestamp: new Date().toISOString(),
      data,
    });
  }

  private async publish(event: { type: string; timestamp: string; data: unknown }): Promise<void> {
    if (!this.redis.isAvailable()) {
      this.logger.warn('Redis not available - context event not published');
      return;
    }

    try {
      const payload = JSON.stringify(event);
      await this.redis.publish(CONTEXT_GRAPH_CHANNEL, payload);
      this.logger.debug(`Published context event: ${event.type}`);
    } catch (error) {
      this.logger.error(`Failed to publish context event: ${event.type}`, error);
    }
  }
}
