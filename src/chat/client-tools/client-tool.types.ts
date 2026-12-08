import { z } from 'zod';

/**
 * Client-tool protocol (browser agent, phase 1 contract).
 *
 * Some tools run on the desktop instead of the server. The server emits a
 * `client_tool_call` SSE event, the desktop runs the tool and POSTs the result
 * to `/chat/client-tool-result`, and the waiting tool `execute()` resumes.
 * Names and shapes here are a cross-repo contract: do not rename.
 */

export const BROWSER_TOOL_NAMES = [
  'browserListTabs',
  'browserOpen',
  'browserSnapshot',
  'browserRead',
  'browserFill',
  'browserClick',
  'browserScroll',
  'browserWaitFor',
  'browserWaitForUser',
] as const;

export type BrowserToolName = (typeof BROWSER_TOOL_NAMES)[number];

export const BROWSER_TOOL_NAME_SET: ReadonlySet<string> = new Set(BROWSER_TOOL_NAMES);

/** Server-side wait budget per tool, in ms. */
export const BROWSER_TOOL_TIMEOUTS_MS: Record<BrowserToolName, number> = {
  browserListTabs: 15_000,
  browserOpen: 45_000,
  browserSnapshot: 30_000,
  browserRead: 30_000,
  browserFill: 600_000,
  browserClick: 30_000,
  browserScroll: 15_000,
  browserWaitFor: 30_000,
  // The user signs in, solves a captcha, or enters a code in the pane.
  browserWaitForUser: 540_000,
};

/** Error codes the desktop may return, plus server-side TIMEOUT. */
export const CLIENT_TOOL_ERROR_CODES = [
  'NO_TAB',
  'NAVIGATION_FAILED',
  'REF_NOT_FOUND',
  'SUBMIT_REQUIRES_USER',
  'SENSITIVE_FIELD',
  'ORIGIN_NOT_ALLOWED',
  'STOPPED_BY_USER',
  'USER_TOOK_OVER',
  'TIMEOUT',
  'BROWSER_DISABLED',
  'INTERNAL',
] as const;

export type ClientToolErrorCode = (typeof CLIENT_TOOL_ERROR_CODES)[number];

// Page titles and URLs are page-controlled, so trim instead of rejecting the
// whole chat request when a page sets an absurd title.
const boundedString = (max: number) => z.string().transform((value) => value.slice(0, max));

export const BrowserCapabilitySchema = z.object({
  // The contract pins version 1. Accept any integer so a newer desktop does not
  // get a 400 on every chat; browser tools only register for version 1.
  version: z.number().int().positive(),
  activeTab: z
    .object({
      tabId: boundedString(128),
      url: boundedString(2048),
      title: boundedString(300),
    })
    .nullable()
    .optional(),
  paneOpen: z.boolean(),
  /**
   * Where browser tools run: the desktop's built-in browser ("app", the
   * default) or the user's own Chrome through Flow in Chrome ("chrome"). Set
   * by the server; clients never send "chrome".
   */
  target: z.enum(['app', 'chrome']).optional(),
});

export type BrowserCapability = z.infer<typeof BrowserCapabilitySchema>;

/** Flow in Chrome is online: the browser is always "live" (the user's Chrome). */
export const CHROME_BROWSER_CAPABILITY: BrowserCapability = {
  version: 1,
  paneOpen: true,
  activeTab: null,
  target: 'chrome',
};

/**
 * The request comes from the Collabute desktop app on a Mac, which can run
 * the mac_* tools. Web and mobile chats never send it, so Flow doesn't
 * reach for a Mac the user isn't sitting at. A malformed value is dropped.
 */
export const MacClientCapabilitySchema = z
  .object({ version: z.number().int().min(1).max(1_000) })
  .optional()
  .catch(undefined);

export const ClientCapabilitiesSchema = z
  .object({
    browser: BrowserCapabilitySchema.optional(),
    mac: MacClientCapabilitySchema,
  })
  .optional();

export type ClientCapabilities = z.infer<typeof ClientCapabilitiesSchema>;

export const SUPPORTED_MAC_CLIENT_VERSION = 1;

/** True when the request comes from a desktop app that can use the Mac (typed or spoken). */
export function clientOffersMacControl(capabilities: ClientCapabilities | undefined): boolean {
  return capabilities?.mac?.version === SUPPORTED_MAC_CLIENT_VERSION;
}

export const SUPPORTED_BROWSER_CAPABILITY_VERSION = 1;

/** Returns the browser capability only when the client speaks a version we support. */
export function getSupportedBrowserCapability(
  capabilities: ClientCapabilities | undefined,
): BrowserCapability | undefined {
  const browser = capabilities?.browser;
  // A client only ever offers its own built-in browser.
  return browser && browser.version === SUPPORTED_BROWSER_CAPABILITY_VERSION
    ? { ...browser, target: 'app' }
    : undefined;
}

export const ClientToolResultBodySchema = z.discriminatedUnion('ok', [
  z.object({
    callId: z.string().trim().min(1).max(128),
    ok: z.literal(true),
    result: z.unknown(),
  }),
  z.object({
    callId: z.string().trim().min(1).max(128),
    ok: z.literal(false),
    error: z.object({
      code: z.string().trim().min(1).max(64),
      message: z.string().max(2_000),
    }),
  }),
]);

export type ClientToolResultBody = z.infer<typeof ClientToolResultBodySchema>;

export type ClientToolResult =
  | { ok: true; result: unknown }
  | { ok: false; error: { code: string; message: string } };

export interface ClientToolCallPayload {
  callId: string;
  toolCallId: string;
  name: BrowserToolName;
  arguments: Record<string, unknown>;
  timeoutMs: number;
}

/** Side-channel event merged into the chat SSE stream. */
export interface ClientToolCallStreamEvent {
  type: 'client_tool_call';
  clientToolCall: ClientToolCallPayload;
}

export interface ClientToolCallRecord {
  userId: string;
  organizationId: string;
  conversationId: string;
  name: BrowserToolName;
  expiresAt: string;
}

export const clientToolCallKey = (callId: string): string => `client-tool:call:${callId}`;
export const clientToolResultKey = (callId: string): string => `client-tool:result:${callId}`;
export const clientToolAnsweredKey = (callId: string): string => `client-tool:answered:${callId}`;
