import type { ChatIntent } from './chat.types';
import type { ToolDefinition } from '../ai';
import type { MemoryIndexNames } from './memory-write-guard';
import type { MacAgentsPresence, MacControlTarget } from './client-tools/mac-agents.service';
import type { MacTurnBudget } from './mac-control-tools';
import type { ArtifactStreamEvent } from './artifacts/artifact.types';
import type { BrowserCapability, ClientToolCallStreamEvent } from './client-tools';

/** Types shared by ChatService and the modules split out of it. */

export interface ChatToolSessionContext {
  clientTools?: ChatClientToolContext;
  /** The chat this turn belongs to; recorded on background jobs it starts. */
  conversationId?: string;
  /** Set when the turn runs inside a background job: jobs don't start jobs. */
  backgroundJobId?: string;
  /** Nobody is watching the run (background job, scheduled routine): no memory writes. */
  unattended?: boolean;
  /**
   * Outside content the turn's input carries besides the user's own message
   * (documents, attached files, pasted text); it taints the turn for memory writes.
   */
  untrustedInput?: string | null;
  /** Every follow-up carries `untrustedInput` too (a Slack or Teams thread's history). */
  untrustedInputPersists?: boolean;
  /** Where to send the user for a memory change this conversation can't confirm. */
  untrustedInputConfirmElsewhere?: string;
  /** Memory names from the turn's memory index, for the memory-write guard. */
  memoryIndexNames?: MemoryIndexNames | null;
  /** The user's Mac, when it's online with a signed-in coding agent (Codex, Claude, Grok). */
  macAgents?: MacAgentsPresence | null;
  /**
   * The user's desktop lets Flow use the Mac itself (mac_* tools). Set only
   * in live chats; independent of the coding agents.
   */
  macControl?: MacControlTarget | null;
  /** The turn's time left for Mac calls, so they stop before the stream times out. */
  macBudget?: MacTurnBudget | null;
  /** Set only for runs whose stream timeouts leave room for a 3-minute generation. */
  artifacts?: ChatArtifactToolContext;
  /** See ReplayChatOptions.letterSurfaces. */
  letterSurfaces?: boolean;
  /**
   * Flow may message the user's inbox (notifyUser): background jobs and
   * scheduled runs only, never a live chat. See offersNotifyUser.
   */
  notifyUser?: boolean;
  meetingId?: string;
  scheduleId?: string;
  posthogProjectId?: string;
  userMessage?: string;
  pastedTexts?: Array<{
    index: number;
    label: string;
    text: string;
  }>;
}

/** Per-request wiring for createArtifact: where its progress events go. */
export interface ChatArtifactToolContext {
  conversationId: string;
  emit: (event: ArtifactStreamEvent) => void;
  abortSignal?: AbortSignal;
}

/** Per-request wiring for tools that run on the client (browser agent). */
export interface ChatClientToolContext {
  browser: BrowserCapability;
  conversationId: string;
  emit: (event: ClientToolCallStreamEvent) => void;
  abortSignal?: AbortSignal;
  /**
   * True only for browser-intent runs, which get the long stream timeouts.
   * Other runs keep the default timeouts, so they get read-only browser tools
   * with waits short enough to finish before the 45s chunk timer.
   */
  longRunning: boolean;
}

export type IntegrationMentionProvider =
  | 'google_calendar'
  | 'outlook_calendar'
  | 'caldav_calendar'
  | 'calendly'
  | 'calcom'
  | 'linear'
  | 'vercel'
  | 'github'
  | 'posthog'
  | 'notion';

export interface RoutedMessagePlan {
  intent: ChatIntent;
  primaryIntent: ChatIntent;
  candidateIntents: ChatIntent[];
  maxSteps: number;
  routeReason: string;
  retryMode: 'none' | 'broaden-on-unavailable-tool';
  eligibleToolNames: string[];
  selectedTools: string[];
  tools: Record<string, ToolDefinition>;
  detail: string;
  mutationRiskSummary: ReturnType<typeof import('./tool-risk').getMutationToolsInPlan>;
}
