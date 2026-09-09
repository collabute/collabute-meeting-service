import { inngest } from '../inngest.client';
import { suggestionReady } from '../inngest.events';
import type { WebSocketService } from '../../websocket/websocket.service';

interface SuggestionNotificationDeps {
  websocket: WebSocketService;
}

/**
 * Handle suggestion ready notifications from communication-service
 * Pushes real-time notification to connected WebSocket clients
 */
export function createSuggestionNotificationWorkflow(deps: SuggestionNotificationDeps) {
  return inngest.createFunction(
    {
      id: 'suggestion-notification-push',
      checkpointing: false,
      triggers: [suggestionReady],
    },
    async ({ event, logger }) => {
      const { userId, organizationId, suggestion } = event.data;

      logger.info('Pushing suggestion notification to WebSocket', {
        userId,
        organizationId,
        suggestionId: suggestion.id,
      });

      // Push to connected WebSocket clients
      deps.websocket.emitSuggestionReady(userId, {
        id: suggestion.id,
        contextType: suggestion.contextType,
        contextId: suggestion.contextId,
        preview: suggestion.preview,
      });

      return { pushed: true, userId, suggestionId: suggestion.id };
    },
  );
}
