import { z } from 'zod';

/**
 * FlowSurface v1: what the desktop notch shows, never how it looks.
 *
 * A surface names a template and carries its data plus a closed list of
 * actions. There are no colour, font, size, HTML or markdown fields, so
 * neither the model nor injected content can style it or add behaviour.
 * Every object is strict: the desktop refuses unknown keys, so this schema
 * does too. The desktop mirrors it in `src/shared/surfaces.ts`.
 *
 * Design: collabute-desktop docs/superpowers/specs/2026-11-05-generative-surfaces-design.md
 */

const MAX_ID = 256;
export const MAX_LABEL = 80;
const MAX_LINE = 600;

const text = (max: number) => z.string().min(1).max(max);

/** http(s) only: no javascript:, data:, file: or custom schemes. */
const httpUrl = z
  .string()
  .max(2_048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname.length > 0;
    } catch {
      return false;
    }
  }, 'Must be an http or https URL');

const isoDateTime = z.iso.datetime({ offset: true });

/**
 * Ids the desktop keeps for itself: `dismiss` is the notch's close button
 * and `flow` is Flow's mark. It refuses a surface that uses them, so this
 * does too. The `dismiss` kind is fine under any other id. Ids can't
 * contain `:` either, which the desktop uses to scope them.
 */
export const RESERVED_ACTION_IDS: ReadonlySet<string> = new Set(['dismiss', 'flow']);

const actionBase = {
  id: text(64)
    .refine((id) => !RESERVED_ACTION_IDS.has(id), 'Reserved action id')
    .refine((id) => !id.includes(':'), 'Action ids cannot contain ":"'),
  label: text(MAX_LABEL),
  style: z.enum(['primary', 'secondary']).optional(),
};

export const SurfaceActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...actionBase,
    kind: z.enum(['confirm', 'cancel']),
    pendingId: text(MAX_ID),
  }),
  z.strictObject({
    ...actionBase,
    kind: z.enum(['approveJob', 'denyJob']),
    jobId: text(MAX_ID),
  }),
  z.strictObject({ ...actionBase, kind: z.literal('openUrl'), url: httpUrl }),
  z.strictObject({ ...actionBase, kind: z.literal('openApp'), route: text(500) }),
  /** Runs as if the user had said `text`. */
  z.strictObject({ ...actionBase, kind: z.literal('say'), text: text(1_000) }),
  z.strictObject({ ...actionBase, kind: z.literal('dismiss') }),
]);

export type SurfaceAction = z.infer<typeof SurfaceActionSchema>;

/** A recipient chip. `address` is always the real address the email goes to. */
export const SurfaceRecipientSchema = z.strictObject({
  name: text(200).optional(),
  address: text(500),
});

export type SurfaceRecipient = z.infer<typeof SurfaceRecipientSchema>;

/**
 * A draft as it will be sent. Subject and body may be empty, and a draft
 * may go only to Cc or Bcc, but it needs at least one recipient somewhere.
 */
export const LetterDataSchema = z
  .strictObject({
    to: z.array(SurfaceRecipientSchema).max(100),
    cc: z.array(SurfaceRecipientSchema).max(100).optional(),
    bcc: z.array(SurfaceRecipientSchema).max(100).optional(),
    subject: z.string().max(1_000),
    /** Plain text, shown as written: never markdown or HTML. */
    body: z.string().max(100_000),
  })
  .refine((letter) => letter.to.length + (letter.cc?.length ?? 0) + (letter.bcc?.length ?? 0) > 0, {
    message: 'A letter needs at least one recipient in to, cc or bcc',
    path: ['to'],
  });

export type LetterData = z.infer<typeof LetterDataSchema>;

/**
 * Each template's data schema. To add a template, add its schema here; the
 * surface union below picks it up.
 */
export const SURFACE_TEMPLATE_DATA = {
  letter: LetterDataSchema,
} as const;

export type SurfaceTemplate = keyof typeof SURFACE_TEMPLATE_DATA;

const surfaceBase = {
  v: z.literal(1),
  id: text(MAX_ID),
  /** Same id with a higher revision morphs the surface in place. */
  revision: z.number().int().positive(),
  size: z.enum(['card', 'sheet']),
  state: z.enum(['draft', 'waiting', 'working', 'done', 'failed', 'expired']),
  accent: z.enum(['auto', 'brand', 'positive', 'negative']).optional(),
  actions: z.array(SurfaceActionSchema).max(4),
  source: z
    .strictObject({
      label: text(MAX_LABEL),
      url: httpUrl.optional(),
      readAt: isoDateTime.optional(),
    })
    .optional(),
  /** Today's text card: what any client that can't draw the template shows. */
  fallback: z.strictObject({ title: text(MAX_LINE), detail: text(MAX_LINE).optional() }),
  /** When the pending action behind the buttons runs out. */
  expiresAt: isoDateTime.optional(),
  /** The headline once the action has succeeded, e.g. "Sent to Ali". */
  done: z.strictObject({ title: text(MAX_LINE), detail: text(MAX_LINE).optional() }).optional(),
};

const templateSurface = <T extends SurfaceTemplate>(template: T) =>
  z.strictObject({
    ...surfaceBase,
    template: z.literal(template),
    data: SURFACE_TEMPLATE_DATA[template],
  });

export const FlowSurfaceSchema = z
  .discriminatedUnion('template', [templateSurface('letter')])
  .refine(
    (surface) =>
      new Set(surface.actions.map((action) => action.id)).size === surface.actions.length,
    { message: 'Action ids must be unique', path: ['actions'] },
  );

export type FlowSurface = z.infer<typeof FlowSurfaceSchema>;
export type LetterSurface = Extract<FlowSurface, { template: 'letter' }>;
