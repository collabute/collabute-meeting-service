import { Logger } from '@nestjs/common';
import { PENDING_ACTION_TTL_SECONDS, type ChromeClickDraft } from '../pending-action.types';
import {
  FlowSurfaceSchema,
  type FlowSurface,
  type LetterData,
  type SurfaceRecipient,
} from './surface.schema';

const logger = new Logger('SurfaceFromToolResult');

export interface SurfaceContext {
  conversationId: string;
  /** Defaults to Date.now(); fixed in tests. */
  now?: number;
  /**
   * The lowest revision to use, so a second preview in the same second
   * still morphs over the first.
   */
  minRevision?: number;
}

/** Over any of these, a letter opens as a scrolling sheet instead of a card. */
const CARD_MAX_BODY_CHARS = 400;
const CARD_MAX_BODY_LINES = 8;
const CARD_MAX_RECIPIENTS = 3;

const ADDRESS = /^[^\s@<>]+@[^\s@<>]+$/;
const LOOKS_LIKE_ADDRESS = /[^\s@<>]+@[^\s@<>]+/;

/**
 * Parses one recipient string as the email will be sent. `Name <addr>` gives
 * a name and the address in the brackets; anything else is used whole as the
 * address, so the chip always shows what the email really goes to. A display
 * name that itself looks like an address is dropped: it could only mislead
 * ("ceo@bank.com" <someone@else.co>).
 */
export function parseRecipient(raw: string): SurfaceRecipient {
  const value = raw.trim();
  const match = /^(.*?)\s*<([^<>]*)>$/.exec(value);
  if (!match) return { address: value };
  const address = match[2].trim();
  const name = match[1]
    .trim()
    .replace(/^"(.*)"$/s, '$1')
    .trim();
  if (!ADDRESS.test(address) || /[<>]/.test(name)) return { address: value };
  if (!name || LOOKS_LIKE_ADDRESS.test(name)) return { address };
  return { name, address };
}

/** "Ali" for "Ali Rezaei", the whole name for "Rezaei, Ali", else the address. */
function shortName(recipient: SurfaceRecipient): string {
  const name = recipient.name;
  if (!name) return recipient.address;
  if (name.includes(',')) return name;
  const first = name.split(/\s+/)[0];
  return first.replace(/[.]+$/, '').length >= 2 ? first : name;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
}

function letterSize(data: LetterData): 'card' | 'sheet' {
  const recipients = data.to.length + (data.cc?.length ?? 0) + (data.bcc?.length ?? 0);
  const lines = data.body.split(/\r\n|\r|\n/).length;
  return data.body.length > CARD_MAX_BODY_CHARS ||
    lines > CARD_MAX_BODY_LINES ||
    recipients > CARD_MAX_RECIPIENTS
    ? 'sheet'
    : 'card';
}

/** Where each draft site's text was read, for the surface's source line. */
const DRAFT_SITE_HOSTS: Record<ChromeClickDraft['site'], string> = {
  gmail: 'mail.google.com',
};

/**
 * The surface for a prepared action's tool result, or null when there's
 * nothing to show (or it doesn't validate, in which case the turn keeps
 * today's text card). No model call. A Flow in Chrome Send click becomes a
 * letter built from `storedDraft`, the draft stored with its pending action
 * for confirm; the tool result never carries the draft's text, and nothing
 * in the result or the model's prose goes into the letter. Text is copied
 * as plain data; nothing in it can add actions or change the template.
 */
export function surfaceFromToolResult(
  toolResult: { name?: string; result: unknown } | undefined,
  storedDraft: ChromeClickDraft | null | undefined,
  ctx: SurfaceContext,
): FlowSurface | null {
  const result = toolResult?.result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const record = result as Record<string, unknown>;
  if (record.type === 'chrome_click' && storedDraft) {
    return letterSurface(record, storedDraft, ctx);
  }
  return null;
}

function letterSurface(
  record: Record<string, unknown>,
  draft: ChromeClickDraft,
  ctx: SurfaceContext,
): FlowSurface | null {
  if (record.requiresConfirmation !== true || record.error) return null;
  const pendingId = typeof record.pendingId === 'string' ? record.pendingId : '';
  if (!pendingId) return null;

  const to = stringList(draft.to).map(parseRecipient);
  const cc = stringList(draft.cc).map(parseRecipient);
  const bcc = stringList(draft.bcc).map(parseRecipient);
  const data: LetterData = {
    to,
    ...(cc.length ? { cc } : {}),
    ...(bcc.length ? { bcc } : {}),
    subject: typeof draft.subject === 'string' ? draft.subject : '',
    body: typeof draft.body === 'string' ? draft.body : '',
  };

  const now = ctx.now ?? Date.now();
  const first = to[0] ? shortName(to[0]) : '';
  const candidate = {
    v: 1,
    id: `srf_email_${ctx.conversationId || pendingId}`,
    revision: Math.max(Math.floor(now / 1000), ctx.minRevision ?? 1),
    template: 'letter',
    size: letterSize(data),
    state: 'waiting',
    accent: 'auto',
    data,
    actions: [
      { id: 'cancel', label: 'Cancel', style: 'secondary', kind: 'cancel', pendingId },
      { id: 'confirm', label: 'Send', style: 'primary', kind: 'confirm', pendingId },
    ],
    source: { label: `Read from ${DRAFT_SITE_HOSTS[draft.site] ?? 'the page'}` },
    fallback: { title: `Send to ${first}?`, detail: data.subject },
    expiresAt: new Date(now + PENDING_ACTION_TTL_SECONDS * 1000).toISOString(),
    done: { title: `Sent to ${first}`, detail: data.subject },
  };

  const parsed = FlowSurfaceSchema.safeParse(candidate);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    logger.warn(`Letter surface failed validation, using the text card: ${issues}`);
    return null;
  }
  return parsed.data;
}
