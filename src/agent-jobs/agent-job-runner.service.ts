import { Injectable, Logger } from '@nestjs/common';
import { ChatService } from '../chat/chat.service';
import type { UserContext } from '../chat/chat.types';
import {
  connectPromptFrom,
  pendingConfirmationFrom,
  stepStatus,
  type VoiceConnectPrompt,
  type VoicePendingConfirmation,
} from '../chat/voice-turn.helpers';
import { AgentJobsStore } from './agent-jobs.store';

export interface JobRoundOutcome {
  /** Text written after the last tool call: the agent's answer this round. */
  answer: string;
  /** Everything it wrote, for the result. */
  text: string;
  confirmation: VoicePendingConfirmation | null;
  connect: VoiceConnectPrompt | null;
}

/**
 * Runs one round of a background job through the normal chat agent, in the
 * job's own chat session, and records each tool step on the job as it goes.
 * A round ends when the agent answers or prepares something that needs the
 * user's OK.
 */
@Injectable()
export class AgentJobRunner {
  private readonly logger = new Logger(AgentJobRunner.name);

  constructor(
    private readonly chatService: ChatService,
    private readonly store: AgentJobsStore,
  ) {}

  async runRound(input: {
    jobId: string;
    conversationId: string;
    userContext: UserContext;
    message: string;
  }): Promise<JobRoundOutcome> {
    let text = '';
    let answer = '';
    let confirmation: VoicePendingConfirmation | null = null;
    let connect: VoiceConnectPrompt | null = null;
    let toolsStarted = 0;

    for await (const event of this.chatService.streamChat(
      { message: input.message, conversationId: input.conversationId },
      input.userContext,
      { backgroundJobId: input.jobId },
    )) {
      if (event.type === 'chunk' && event.content) {
        text += event.content;
        answer += event.content;
      } else if (event.type === 'tool_call') {
        answer = '';
      } else if (event.type === 'step' && event.step) {
        const label = stepStatus(event.step);
        if (!label) continue;
        toolsStarted += 1;
        await this.store
          .addStep(
            input.jobId,
            { label, key: event.step.key, status: 'started', at: new Date().toISOString() },
            // No real total is known; creep toward done as tools run.
            Math.min(0.9, 0.15 + 0.15 * toolsStarted),
          )
          .catch((error: unknown) => this.logger.warn(`Could not record step: ${String(error)}`));
      } else if (event.type === 'tool_result') {
        confirmation = pendingConfirmationFrom(event.toolResult) ?? confirmation;
        connect = connectPromptFrom(event.toolResult) ?? connect;
      } else if (event.type === 'error') {
        throw new Error(event.error || 'The agent could not finish the job');
      }
    }

    return { answer: answer.trim() || text.trim(), text: text.trim(), confirmation, connect };
  }
}
