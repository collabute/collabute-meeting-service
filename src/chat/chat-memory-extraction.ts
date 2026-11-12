import type { UserContext } from './chat.types';
import {
  scheduledReportOf,
  type AgentMemoryExtractionKind,
  extractAgentMemoriesFromConversation,
} from './agent-memory';
import { turnMayHoldMemory } from './memory-extraction-gate';
import type { ChatService } from './chat.service';

/** Extracting agent memories from a finished conversation and storing them. Split out of ChatService. */

export function shouldAttemptAgentMemoryExtraction(
  messages: Array<{ role: 'user' | 'assistant'; content: string }>,
): boolean {
  const combined = messages.map((message) => message.content).join('\n');
  if (combined.length < 120) {
    return false;
  }

  return /\b(prefer|usually|always|never|decided|decision|task|project|channel|deploy|meeting|owner|assignee)\b/i.test(
    combined,
  );
}

export function extractAndStoreAgentMemories(
  svc: ChatService,
  userContext: UserContext,
  conversationId: string,
  messages: Array<{ role: 'user' | 'assistant'; content: string }>,
  coreRoute = false,
  scheduledRun = false,
): void {
  // A scheduled run's "user" message is the app's writing instructions plus
  // the schedule's request, both stored on the schedule already. Saved as
  // memories, they came back as the user's preferences on every run, so only
  // what the report found is read.
  if (scheduledRun) {
    const report = scheduledReportOf(messages);
    if (report) storeExtractedAgentMemories(svc, userContext, conversationId, report, 'report');
    return;
  }
  // Core turns look at this turn's exchange, not the whole window; see memory-extraction-gate.ts.
  const worthLooking = coreRoute
    ? turnMayHoldMemory(messages)
    : shouldAttemptAgentMemoryExtraction(messages);
  if (!worthLooking) {
    return;
  }
  storeExtractedAgentMemories(svc, userContext, conversationId, messages, 'conversation');
}

export function storeExtractedAgentMemories(
  svc: ChatService,
  userContext: UserContext,
  conversationId: string,
  messages: Array<{ role: 'user' | 'assistant'; content: string }>,
  kind: AgentMemoryExtractionKind,
): void {
  void (async () => {
    if (await svc.isHomeChatDeleted(conversationId)) {
      return;
    }

    const memories = await extractAgentMemoriesFromConversation({
      aiService: svc.aiService,
      userId: userContext.userId,
      organizationId: userContext.organizationId,
      messages,
      kind,
    });

    // The user may have deleted the chat while extraction ran.
    if (memories.length === 0 || (await svc.isHomeChatDeleted(conversationId))) {
      return;
    }

    const result = await svc.gatewayMemory.storeMemories({
      userId: userContext.userId,
      organizationId: userContext.organizationId,
      conversationId,
      memories,
    });

    if (!result.success) {
      svc.logger.warn(
        `[AgentMemory] Failed to store extracted memories for conversation ${conversationId}`,
      );
    }
  })().catch((error) => {
    svc.logger.warn(
      `[AgentMemory] Memory extraction failed for conversation ${conversationId}: ${error}`,
    );
  });
}
