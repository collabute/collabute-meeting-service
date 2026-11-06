import { Logger } from '@nestjs/common';
import { PENDING_ACTION_TTL_SECONDS, type ChromeClickDraft } from '../pending-action.types';
import {
  FlowSurfaceSchema,
  MAX_LABEL,
  type FlowSurface,
  type LetterData,
  type SurfaceRecipient,
} from './surface.schema';
import { LETTER_COPY, surfaceLanguage, type SurfaceLanguage } from './surface-language';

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
  /** The language of the Letter's own words (title, source line). Defaults to English. */
  language?: SurfaceLanguage;
}

/** Over any of these, a letter opens as a scrolling sheet instead of a card. */
const CARD_MAX_BODY_CHARS = 400;
const CARD_MAX_BODY_LINES = 8;
const CARD_MAX_RECIPIENTS = 3;

const ADDRESS = /^[^\s@<>]+@[^\s@<>]+$/;
const LOOKS_LIKE_ADDRESS = /[^\s@<>]+@[^\s@<>]+/;

/** Unicode format (Cf) and control (Cc) characters: invisible, or they reorder text. */
const FORMAT_OR_CONTROL = /[\p{Cf}\p{Cc}]/u;
/** Bidi embeddings, overrides and isolates: they can make text read backwards. */
const DIRECTION_CONTROLS = /[\u202A-\u202E\u2066-\u2069]/;
/** Controls plus direction controls; ZWNJ and the like stay, Persian names need them. */
const NAME_HIDDEN = /[\p{Cc}\u202A-\u202E\u2066-\u2069]/u;

/**
 * An address the chip can show as is: no invisible or reordering
 * characters, and an ASCII domain (no lookalike letters from other scripts).
 */
function isShowableAddress(address: string): boolean {
  if (FORMAT_OR_CONTROL.test(address)) return false;
  const at = address.lastIndexOf('@');
  const domain = at >= 0 ? address.slice(at + 1) : '';
  return /^[\x21-\x7e]*$/.test(domain);
}

/**
 * Parses one recipient string as the email will be sent. `Name <addr>` gives
 * a name and the address in the brackets; anything else is used whole as the
 * address, so the chip always shows what the email really goes to. A display
 * name that itself looks like an address is dropped: it could only mislead
 * ("ceo@bank.com" <someone@else.co>). Returns null when the recipient can't
 * be shown honestly: an address with a format or control character (U+200B,
 * U+202E, …) or a non-ASCII domain, or a name with a control or direction
 * override. The caller then builds no letter, and the user gets the plain
 * confirmation instead of a chip that hides where the email goes.
 */
export function parseRecipient(raw: string): SurfaceRecipient | null {
  const value = raw.trim();
  const match = /^(.*?)\s*<([^<>]*)>$/.exec(value);
  if (!match) return isShowableAddress(value) ? { address: value } : null;
  const address = match[2].trim();
  const name = match[1]
    .trim()
    .replace(/^"(.*)"$/s, '$1')
    .trim();
  if (!ADDRESS.test(address) || /[<>]/.test(name)) {
    return isShowableAddress(value) ? { address: value } : null;
  }
  if (!isShowableAddress(address) || NAME_HIDDEN.test(name)) return null;
  if (!name || LOOKS_LIKE_ADDRESS.test(name)) return { address };
  return { name, address };
}

/** Every recipient parsed, or null if any can't be shown. */
function parseRecipients(list: string[]): SurfaceRecipient[] | null {
  const parsed = list.map(parseRecipient);
  return parsed.every((recipient): recipient is SurfaceRecipient => recipient !== null)
    ? parsed
    : null;
}

/**
 * Who the title names: the first recipient by address, never by display
 * name (a draft can say "Mom <x@evil.co>"), plus how many others there are
 * across to, cc and bcc. With no To, that's the first Cc, else the first
 * Bcc. Addresses are at most 500 characters and drafts at most 300
 * recipients, so the title stays within the schema's line.
 */
function recipientSummary(recipients: SurfaceRecipient[], language: SurfaceLanguage): string {
  const [first, ...rest] = recipients;
  if (!first) return '';
  return LETTER_COPY[language].recipients(first.address, rest.length);
}

/**
 * The letter's "Send to …?" title. With `maxLength`, a title over it keeps
 * the end of the first address after an ellipsis, so the domain stays
 * visible, rather than being cut anywhere: the address's isolate is always
 * closed and "and N others" always kept.
 */
export function letterTitle(
  recipients: SurfaceRecipient[],
  language: SurfaceLanguage,
  maxLength = Infinity,
): string {
  const copy = LETTER_COPY[surfaceLanguage(language)];
  const [first, ...rest] = recipients;
  const titleFor = (address: string) =>
    copy.sendTo(first ? copy.recipients(address, rest.length) : '');
  const address = first?.address ?? '';
  const over = titleFor(address).length - maxLength;
  if (over <= 0) return titleFor(address);
  // One character of the room goes to the ellipsis.
  let end = address.slice(Math.min(address.length, over + 1));
  // Never start on the second half of a surrogate pair.
  if (/^[\uDC00-\uDFFF]/.test(end)) end = end.slice(1);
  return titleFor(`\u2026${end}`);
}

/**
 * A recipient list's strings, [] when there is no list, or null when any
 * entry is blank or not a string: dropping it would show a letter that
 * leaves out where the email really goes (a blank To beside a Cc would read
 * as Cc only).
 */
function recipientList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return [];
  const list = value.filter(
    (item): item is string => typeof item === 'string' && item.trim().length > 0,
  );
  return list.length === value.length ? list : null;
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
 * The letter's source line, within the label limit. A long sender address
 * drops the "read from" part, and one too long even alone drops the sender,
 * rather than failing the whole letter or cutting the address. In Persian
 * and Arabic the address and host are isolated, which counts toward the
 * limit too.
 */
export function letterSourceLabel(
  address: string | undefined,
  host: string | undefined,
  language: SurfaceLanguage = 'en',
): string {
  const labels = LETTER_COPY[surfaceLanguage(language)].sourceLabels(address, host);
  // The last label is "read from <host>" alone, short for any host we know.
  return labels.find((label) => label.length <= MAX_LABEL) ?? labels[labels.length - 1];
}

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

  const lists = [draft.to, draft.cc, draft.bcc].map(recipientList);
  if (lists.some((list) => list === null)) {
    logger.warn('Letter surface refused: a blank or malformed recipient');
    return null;
  }
  const [to, cc, bcc] = lists.map((list) => parseRecipients(list ?? []));
  const subject = typeof draft.subject === 'string' ? draft.subject : '';
  // A draft without `from` came from an extension that didn't read it (or
  // was stored before it did): its text isn't shown, the hash still guards
  // the click.
  if (typeof draft.from !== 'string') {
    logger.warn('Letter surface refused: the draft has no From field');
    return null;
  }
  // "" means the compose had no From field to read.
  const from = draft.from.trim() ? parseRecipient(draft.from) : undefined;
  // Hidden characters in who or what: no letter, the plain confirmation instead.
  if (
    !to ||
    !cc ||
    !bcc ||
    from === null ||
    DIRECTION_CONTROLS.test(subject) ||
    /\p{Cc}/u.test(subject)
  ) {
    logger.warn('Letter surface refused: hidden characters in a sender, recipient or the subject');
    return null;
  }
  const host: string | undefined = DRAFT_SITE_HOSTS[draft.site];
  // Anything but a known language is English.
  const language = surfaceLanguage(ctx.language);
  const copy = LETTER_COPY[language];
  const data: LetterData = {
    to,
    ...(cc.length ? { cc } : {}),
    ...(bcc.length ? { bcc } : {}),
    subject,
    body: typeof draft.body === 'string' ? draft.body : '',
  };

  const now = ctx.now ?? Date.now();
  const recipients = [...to, ...cc, ...bcc];
  const who = recipientSummary(recipients, language);
  // An empty subject leaves the second line out rather than showing a blank.
  const detail = data.subject.trim() ? { detail: data.subject } : {};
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
    // The alias the email goes out as, shown by its address.
    source: { label: letterSourceLabel(from?.address, host, language) },
    fallback: { title: letterTitle(recipients, language), ...detail },
    expiresAt: new Date(now + PENDING_ACTION_TTL_SECONDS * 1000).toISOString(),
    done: { title: copy.sentTo(who), ...detail },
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
