import type { ClaimedCaptureCommand } from '../persistence/capture-command.repository';

export const BOT_AUTHORITY_LIFECYCLE = Symbol('BOT_AUTHORITY_LIFECYCLE');

export interface BotAuthorityLifecycle {
  run<T>(command: ClaimedCaptureCommand, now: Date, invokeProvider: () => Promise<T>): Promise<T>;
}
