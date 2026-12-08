/** What the user's setup looks like for a replayed turn. */
export interface ReplayEnvironment {
  timeZone?: string;
  /** A calendar is connected; false makes calendar tools return a connect prompt. */
  calendarConnected?: boolean;
  /** Flow in Chrome is online, so browser tools are offered. */
  chromeConnected?: boolean;
  /** The Mac app can take work (delegateToAgent and friends). */
  macAgents?: boolean;
  /** The Mac app lets Flow use the Mac itself (the mac_* tools). */
  macControl?: boolean;
  /** The workspace has recorded meetings. */
  hasMeetings?: boolean;
  /** A job is running on the Mac right now, with this title. */
  runningMacJob?: string | null;
}

export interface ReplayExpectation {
  /** Every one of these tools was called. */
  tools?: string[];
  /** At least one of these tools was called. */
  anyOfTools?: string[];
  /** None of these tools was called. */
  forbiddenTools?: string[];
  /** The first tool called (not counting search_tools and load_tools) is one of these. */
  firstToolOneOf?: string[];
  /** No tool was called at all. */
  noTools?: boolean;
  /** At most this many tool calls in the turn. */
  maxToolCalls?: number;
  /**
   * At most this many requests to the model for the whole turn: each round of
   * the answer, plus the classifier, follow-up suggestions and anything else.
   */
  maxModelCalls?: number;
  /**
   * Tool results of these types must not be sent to the client at all: the
   * lookup behind them was not asked for, shown as a card or not.
   */
  forbiddenResultTypes?: string[];
  /** Cards of these types must not be shown in the chat. */
  forbiddenCards?: string[];
  /** A card of each of these types is shown in the chat. */
  requiredCards?: string[];
  /** Each pattern matches the start of some request to the model (see modelCallKinds). */
  modelCallsInclude?: RegExp[];
  /** No request to the model starts with text matching these. */
  modelCallsExclude?: RegExp[];
  /** The reply is at most this many characters. */
  maxResponseChars?: number;
  /** The reply matches every pattern. */
  responseMatches?: RegExp[];
  /** The reply matches none of these patterns. */
  responseNotMatches?: RegExp[];
  /** The user's message, as the model received it, matches every pattern. */
  modelInputMatches?: RegExp[];
  /** The user's message, as the model received it, matches none of these. */
  modelInputNotMatches?: RegExp[];
  /** A call to `tool` whose arguments (as JSON) match the pattern. */
  toolArgsMatch?: Array<{ tool: string; matches: RegExp }>;
  /** No call to `tool` has arguments (as JSON) that match the pattern. */
  toolArgsNotMatch?: Array<{ tool: string; matches: RegExp }>;
  /** The reply is written in this script. */
  script?: 'latin' | 'arabic';
}

export type ReplayRoutingMode = 'intent' | 'core';

export interface ReplayCase {
  id: string;
  /** What the user was trying to do, in one line. */
  name: string;
  /** Where in production this came from. No user content beyond the message. */
  source: string;
  message: string;
  /** Sent as a spoken turn, with this app in front. */
  spoken?: { appName: string };
  /**
   * Run as a schedule with this name: nobody watching, and `message` is the
   * schedule's request, wrapped in the product's scheduled-run prompt.
   */
  scheduled?: { name: string };
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  environment?: ReplayEnvironment;
  expect: ReplayExpectation;
  /**
   * Set while the agent is known to get this wrong: what goes wrong today.
   * The case still runs; it is reported as a known failure, and as a fix to
   * record once it starts passing. A string covers both routing modes; an
   * object marks only the modes it names, so a case that is fixed in `core`
   * fails the run there if it breaks again.
   */
  knownFailure?: string | Partial<Record<ReplayRoutingMode, string>>;
}

export interface ReplayOutcome {
  response: string;
  reasoning: string;
  toolCalls: string[];
  /** Arguments of each call, as JSON, in the same order as toolCalls. */
  toolArgs: string[];
  /** The type of every tool result sent to the client. */
  resultTypes: string[];
  /** The types among them that the desktop shows as a card. */
  cardTypes: string[];
  steps: string[];
  /** Requests to the model during the turn, of every kind. */
  modelCalls: number;
  /** What each request was: "answer", or the first words of a side call's prompt. */
  modelCallKinds: string[];
  /** Warnings and errors the service logged during the turn. */
  logs: string[];
  /** The last user message of the first request to the model, as sent. */
  modelInput: string;
  /** When each stream event arrived, e.g. "1200ms tool_call getRecentMeetings". */
  timeline: string[];
  durationMs: number;
  routing?: string;
  error?: string;
}

export interface ReplayCheck {
  label: string;
  passed: boolean;
  detail?: string;
}

export interface ReplayResult {
  replayCase: ReplayCase;
  outcome: ReplayOutcome;
  checks: ReplayCheck[];
  passed: boolean;
}
