import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * Minimal participant identity used for upsert + relationship lookups.
 * Email is normalized (lowercased/trimmed) by the gateway; name is best-known.
 */
export interface ParticipantInput {
  email?: string;
  name?: string;
}

export interface UpsertParticipantsRequest {
  organizationId: string;
  participants: ParticipantInput[];
  source: 'calendar' | 'meeting_transcript';
  /** Optional event/meeting id for edge creation. */
  meetingId?: string;
}

export interface UpsertParticipantsResponse {
  upserted: number;
  linkedToUsers: number;
}

export interface RelationshipContextRequest {
  userId: string;
  organizationId: string;
  meetingTitle?: string;
  participants: Array<{ email: string; name?: string }>;
}

export interface RelationshipMeeting {
  id: string;
  title: string;
  startTime: string;
  summary?: string;
}

export interface RelationshipTask {
  id: string;
  title: string;
  status: string;
  priority?: string;
}

export interface RelationshipDecision {
  id: string;
  title: string;
  decisionType: string;
  madeAt: string;
}

export interface RelationshipTopic {
  id: string;
  name: string;
}

export interface RelationshipParticipant {
  email: string;
  name: string;
  isInternalUser: boolean;
  sharedMeetings: RelationshipMeeting[];
  jointDecisions: RelationshipDecision[];
  openSharedTasks: Array<{ id: string; title: string; status: string }>;
  commonTopics: RelationshipTopic[];
  knownContext: string | null;
}

export interface RelationshipContextResponse {
  self: {
    recentMeetings: RelationshipMeeting[];
    openTasks: RelationshipTask[];
  };
  participants: RelationshipParticipant[];
  thin: boolean;
}

export interface OpenProblem {
  kind: 'blocker' | 'decision_request';
  id: string;
  title: string;
  detail: string;
  sourceMeetingId: string | null;
  sourceMeetingTitle: string | null;
}

const TIMEOUT = 5000;

/**
 * Client for the gateway's participant-entity + relationship-context endpoints.
 * Mirrors GatewayMemoryClient: best-effort with a hard timeout and graceful
 * fallback (never throws; returns null on failure) so the reminder cron is safe.
 */
@Injectable()
export class ParticipantContextClient {
  private readonly logger = new Logger(ParticipantContextClient.name);
  private readonly gatewayUrl: string;
  private readonly internalKey: string;

  constructor(private readonly config: ConfigService) {
    this.gatewayUrl =
      this.config.get<string>('API_GATEWAY_URL') ??
      this.config.get<string>('GATEWAY_URL') ??
      'http://localhost:8080';
    this.internalKey = this.config.get<string>('INTERNAL_SERVICE_KEY') ?? '';
  }

  /** Idempotently upsert meeting participants as Person entities in the context graph. */
  async upsertParticipants(
    request: UpsertParticipantsRequest,
  ): Promise<UpsertParticipantsResponse | null> {
    if (request.participants.length === 0) {
      return { upserted: 0, linkedToUsers: 0 };
    }
    try {
      const response = await this.post<Partial<UpsertParticipantsResponse>>(
        '/internal/context/participants/upsert',
        request,
      );
      return {
        upserted: response.upserted ?? 0,
        linkedToUsers: response.linkedToUsers ?? 0,
      };
    } catch (error) {
      this.logger.warn(`Participant upsert failed for org=${request.organizationId}`, error);
      return null;
    }
  }

  /** Fetch relationship context between the requesting user and the meeting participants. */
  async getRelationshipContext(
    request: RelationshipContextRequest,
  ): Promise<RelationshipContextResponse | null> {
    try {
      const response = await this.post<Partial<RelationshipContextResponse>>(
        '/internal/context/relationship',
        request,
      );
      return {
        self: {
          recentMeetings: response.self?.recentMeetings ?? [],
          openTasks: response.self?.openTasks ?? [],
        },
        participants: response.participants ?? [],
        thin: response.thin ?? true,
      };
    } catch (error) {
      this.logger.warn(`Relationship context fetch failed for user=${request.userId}`, error);
      return null;
    }
  }

  /** Active blockers and open decision requests shared with these attendee emails. */
  async getOpenProblems(request: {
    organizationId: string;
    attendeeEmails: string[];
  }): Promise<OpenProblem[]> {
    if (request.attendeeEmails.length === 0) return [];
    try {
      const response = await this.post<{ problems?: OpenProblem[] }>(
        '/internal/context/open-problems',
        request,
      );
      return response.problems ?? [];
    } catch (error) {
      this.logger.warn(`Open-problem fetch failed for org=${request.organizationId}`, error);
      return [];
    }
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const url = `${this.gatewayUrl}${path}`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TIMEOUT);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-key': this.internalKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        throw new Error(
          `Gateway request failed code=PARTICIPANT_CONTEXT_UPSTREAM_ERROR status=${response.status}`,
        );
      }

      return response.json() as Promise<T>;
    } catch (error) {
      clearTimeout(timeoutId);

      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error(`Gateway ${path} timeout after ${TIMEOUT}ms`);
      }

      throw error;
    }
  }
}
