import { z } from 'zod';

const boundedId = z.string().trim().min(1).max(200);
export const IdempotencyKeySchema = z
  .string()
  .min(8)
  .max(128)
  .refine((value) => value === value.trim());

export const CaptureIdSchema = boundedId;
export const CapturePolicyUpdateSchema = z
  .object({
    expectedVersion: z.number().int().positive(),
    mode: z.enum(['DISABLED', 'ASK_EACH', 'HOSTED_ONLY', 'SELECTED', 'ALL_ELIGIBLE']),
    botDisplayName: z.string().trim().min(1).max(80),
    captureVideo: z.boolean(),
    retentionHours: z.number().int().min(1).max(744),
    joinLeadSeconds: z.number().int().min(0).max(3600),
  })
  .strict();

export const UpcomingCaptureQuerySchema = z
  .object({ limit: z.coerce.number().int().min(1).max(100).default(25) })
  .strict();

export const ManualCaptureSchema = z
  .object({
    meetingUrl: z.string().min(1).max(2048),
    scheduledJoinAt: z.string().datetime({ offset: false }).optional(),
    calendarEventId: boundedId.optional(),
  })
  .strict();

/** Browser companions may report only the Meet URL observed after joining. */
export const BrowserCaptureSchema = z.object({ meetingUrl: z.string().min(1).max(2048) }).strict();

/** Acceptance is intentionally bodyless: the server selects the active disclosure. */
export const CaptureConsentAcceptSchema = z.object({}).strict();

export type CapturePolicyUpdateInput = z.infer<typeof CapturePolicyUpdateSchema>;
export type UpcomingCaptureQuery = z.infer<typeof UpcomingCaptureQuerySchema>;
export type ManualCaptureInput = z.infer<typeof ManualCaptureSchema>;
export type BrowserCaptureInput = z.infer<typeof BrowserCaptureSchema>;
