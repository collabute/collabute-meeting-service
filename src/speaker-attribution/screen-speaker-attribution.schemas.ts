import { z } from 'zod';

const observedNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((value) => !/\p{Cc}/u.test(value))
  .refine((value) => !/(?:https?:\/\/|www\.)/iu.test(value))
  .refine((value) => !/@/u.test(value));

const observedAtSchema = z.number().int().nonnegative();

export const SpeakerObservationEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ACTIVE_SPEAKERS'),
    observedAt: observedAtSchema,
    names: z.array(observedNameSchema).max(50),
    confidence: z.number().min(0).max(1),
  }),
  z.object({
    type: z.literal('PARTICIPANTS'),
    observedAt: observedAtSchema,
    names: z.array(observedNameSchema).max(500),
    selfName: observedNameSchema.nullable(),
  }),
]);

export const SpeakerObservationsSchema = z.object({
  meetingId: z.string().min(1).max(200),
  detector: z.object({
    app: z.enum(['zoom', 'teams', 'meet', 'slack', 'webex', 'other']),
    method: z.enum(['accessibility', 'vision']),
    version: z.string().trim().min(1).max(64),
  }),
  events: z.array(SpeakerObservationEventSchema).min(1).max(200),
  ownership: z
    .object({
      ownershipId: z.string().min(1).max(200),
      generation: z.number().int().positive(),
      leaseToken: z.string().trim().min(32).max(512),
    })
    .optional(),
});

export type SpeakerObservationEvent = z.infer<typeof SpeakerObservationEventSchema>;
export type SpeakerObservationsPayload = z.infer<typeof SpeakerObservationsSchema>;
