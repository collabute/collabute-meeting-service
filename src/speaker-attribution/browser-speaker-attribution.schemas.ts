import { z } from 'zod';

const browserEmailMarker = /@/u;
const boundedId = z.string().trim().min(1).max(200);
export const BrowserSpeakerObservationIdSchema = boundedId;

const browserParticipantNameSchema = z
  .string()
  .min(1)
  .max(80)
  .refine((value) => value === value.trim() && !/\p{Cc}/u.test(value))
  .refine((value) => !/(?:https?:\/\/|www\.|meet\.google\.com)/iu.test(value))
  .refine((value) => !browserEmailMarker.test(value));

const browserObservationBase = {
  eventId: z.string().uuid(),
  sequence: z.number().int().positive().max(2_147_483_647),
  observedAt: z.number().int().nonnegative(),
};

export const BrowserSpeakerObservationsSchema = z
  .object({
    meetingUrl: z
      .string()
      .max(2048)
      .refine((value) => /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/u.test(value)),
    /**
     * Deprecated: identified a notetaker capture session. Older Browser
     * Companion builds may still send it; it is accepted and ignored.
     */
    captureId: boundedId.optional(),
    observationSessionId: z.string().uuid(),
    detectorVersion: z.string().trim().min(1).max(64),
    batchId: z.string().uuid(),
    events: z
      .array(
        z.union([
          z
            .object({
              ...browserObservationBase,
              type: z.literal('ACTIVE_SPEAKER_CHANGED'),
              displayName: browserParticipantNameSchema.nullable(),
            })
            .strict(),
          z
            .object({
              ...browserObservationBase,
              type: z.literal('PARTICIPANTS_SEEN'),
              participantNames: z.array(browserParticipantNameSchema).max(50),
              participantCount: z.number().int().nonnegative().max(500),
            })
            .strict()
            .superRefine((value, context) => {
              if (new Set(value.participantNames).size !== value.participantNames.length) {
                context.addIssue({
                  code: 'custom',
                  path: ['participantNames'],
                  message: 'Names must be unique.',
                });
              }
            }),
          z.object({ ...browserObservationBase, type: z.literal('MEETING_ENDED') }).strict(),
        ]),
      )
      .min(1)
      .max(20),
  })
  .strict();

export const BrowserSpeakerSessionResolveSchema = z
  .object({
    meetingUrl: z
      .string()
      .max(2048)
      .refine((value) => /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/u.test(value))
      .optional(),
  })
  .strict();

export const BrowserSpeakerSessionBindSchema = z.object({ meetingId: boundedId }).strict();

export type BrowserSpeakerObservationsInput = z.infer<typeof BrowserSpeakerObservationsSchema>;
export type BrowserSpeakerSessionResolveInput = z.infer<typeof BrowserSpeakerSessionResolveSchema>;
export type BrowserSpeakerSessionBindInput = z.infer<typeof BrowserSpeakerSessionBindSchema>;
