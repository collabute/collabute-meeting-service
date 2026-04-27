/**
 * Redis-backed Run service for creating, updating, and querying Run objects.
 *
 * Each Run captures the full lifecycle of a chat interaction:
 * routing → streaming → completed/failed.
 *
 * Phase 1 of the AI State Management Plan: Redis CRUD for Run objects.
 * Integration into chat.service.ts comes next.
 */

import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../redis';
import { createId } from '@paralleldrive/cuid2';
import type {
  Run,
  RunStatus,
  RunToolCall,
  EvidenceRecord,
  RunOutput,
  RunRouting,
} from './run.types';
import {
  RUN_KEY_PREFIX,
  RUN_CONVERSATION_KEY_PREFIX,
  RUN_TTL_SECONDS,
} from './run.types';

@Injectable()
export class RunService {
  private readonly logger = new Logger(RunService.name);

  constructor(private readonly redis: RedisService) {}

  async createRun(params: {
    conversationId: string;
    userId: string;
    organizationId: string;
    message: string;
    history: Array<{ role: 'user' | 'assistant'; content: string }>;
    historyLength: number;
    hasAttachments: boolean;
    meetingId?: string;
    userName?: string | null;
    userEmail?: string;
    organizationName?: string | null;
    role?: string;
    permissions?: string[];
    model: string;
    replayOfRunId?: string;
    requestedIntentOverride?: Run['metadata']['requestedIntentOverride'];
  }): Promise<Run> {
    const run: Run = {
      id: createId(),
      conversationId: params.conversationId,
      userId: params.userId,
      organizationId: params.organizationId,
      input: {
        message: params.message,
        history: params.history,
        historyLength: params.historyLength,
        hasAttachments: params.hasAttachments,
        meetingId: params.meetingId,
        userName: params.userName,
        userEmail: params.userEmail,
        organizationName: params.organizationName,
        role: params.role,
        permissions: params.permissions,
      },
      routing: {
        primaryIntent: 'general',
        candidateIntents: [],
        routeReason: 'pending',
        selectedTools: [],
        retryMode: 'none',
        retries: [],
      },
      toolCalls: [],
      evidence: [],
      output: {
        response: '',
      },
      metadata: {
        model: params.model,
        startTime: Date.now(),
        casual: false,
        replayOfRunId: params.replayOfRunId,
        requestedIntentOverride: params.requestedIntentOverride,
      },
      status: 'routing',
    };

    await this.persistRun(run);
    await this.addRunToConversation(run.id, run.conversationId);
    return run;
  }

  async updateRouting(runId: string, routing: Partial<RunRouting>): Promise<void> {
    const run = await this.getRun(runId);
    if (!run) {
      this.logger.warn(`[RunService] Cannot update routing: run ${runId} not found`);
      return;
    }
    run.routing = { ...run.routing, ...routing };
    await this.persistRun(run);
  }

  async updateStatus(runId: string, status: RunStatus, error?: string): Promise<void> {
    const run = await this.getRun(runId);
    if (!run) return;
    run.status = status;
    if (error !== undefined) run.error = error;
    if (status === 'completed' || status === 'failed') {
      run.metadata.endTime = Date.now();
    }
    await this.persistRun(run);
  }

  async appendToolCall(runId: string, toolCall: RunToolCall): Promise<void> {
    const run = await this.getRun(runId);
    if (!run) return;
    run.toolCalls.push(toolCall);
    await this.persistRun(run);
  }

  async appendEvidence(runId: string, evidence: EvidenceRecord): Promise<void> {
    const run = await this.getRun(runId);
    if (!run) return;
    run.evidence.push(evidence);
    await this.persistRun(run);
  }

  async updateMetadata(
    runId: string,
    metadata: Partial<Run['metadata']>,
  ): Promise<void> {
    const run = await this.getRun(runId);
    if (!run) return;
    run.metadata = { ...run.metadata, ...metadata };
    await this.persistRun(run);
  }

  async finalizeRun(runId: string, output: RunOutput): Promise<void> {
    const run = await this.getRun(runId);
    if (!run) return;
    run.output = output;
    run.status = 'completed';
    run.metadata.endTime = Date.now();
    await this.persistRun(run);
  }

  async getRun(runId: string): Promise<Run | null> {
    if (!this.redis.isAvailable()) {
      this.logger.warn('[RunService] Redis not available, cannot retrieve run');
      return null;
    }

    try {
      const key = `${RUN_KEY_PREFIX}${runId}`;
      const run = await this.redis.getJSON<Run>(key);
      return run ? this.normalizeRun(run) : null;
    } catch (error) {
      this.logger.error(`[RunService] Failed to retrieve run ${runId}: ${error}`);
      return null;
    }
  }

  async getConversationRuns(
    conversationId: string,
    limit: number = 10,
  ): Promise<Run[]> {
    if (!this.redis.isAvailable()) return [];

    try {
      const key = `${RUN_CONVERSATION_KEY_PREFIX}${conversationId}`;
      const runIds = await this.redis.lrange(key, 0, limit - 1);
      const runs: Run[] = [];
      for (const runId of runIds) {
        const run = await this.getRun(runId);
        if (run) runs.push(run);
      }
      return runs;
    } catch (error) {
      this.logger.error(
        `[RunService] Failed to get conversation runs for ${conversationId}: ${error}`,
      );
      return [];
    }
  }

  private async persistRun(run: Run): Promise<void> {
    if (!this.redis.isAvailable()) {
      this.logger.warn('[RunService] Redis not available, cannot persist run');
      return;
    }

    try {
      const key = `${RUN_KEY_PREFIX}${run.id}`;
      await this.redis.setJSON(key, run, RUN_TTL_SECONDS);
    } catch (error) {
      this.logger.error(`[RunService] Failed to persist run ${run.id}: ${error}`);
    }
  }

  private async addRunToConversation(runId: string, conversationId: string): Promise<void> {
    if (!this.redis.isAvailable()) return;

    try {
      const key = `${RUN_CONVERSATION_KEY_PREFIX}${conversationId}`;
      await this.redis.lpushJSON(key, runId);
      await this.redis.expire(key, RUN_TTL_SECONDS);
    } catch (error) {
      this.logger.error(
        `[RunService] Failed to add run ${runId} to conversation ${conversationId}: ${error}`,
      );
    }
  }

  private normalizeRun(run: Run): Run {
    return {
      ...run,
      input: {
        ...run.input,
        history: run.input.history ?? [],
        permissions: run.input.permissions ?? [],
      },
      metadata: {
        ...run.metadata,
        replayOfRunId: run.metadata.replayOfRunId,
        requestedIntentOverride: run.metadata.requestedIntentOverride,
      },
    };
  }
}
