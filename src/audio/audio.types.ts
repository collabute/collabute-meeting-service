import { z } from 'zod';

const base64Pattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export const LocalCaptureFenceSchema = z.object({
  ownershipId: z.string().min(1).max(200),
  generation: z.number().int().positive(),
  leaseToken: z.string().trim().min(32).max(512),
});

export const AudioChunkUploadSchema = z
  .object({
    sequenceNumber: z.number().int().nonnegative(),
    data: z.string().min(1).max(20_000_000).regex(base64Pattern, 'Audio data must be base64'),
    mimeType: z
      .string()
      .max(160)
      .regex(/^audio\/[a-z0-9.+-]+(?:;.*)?$/i, 'mimeType must be an audio type'),
    duration: z.number().positive().max(60),
    startTime: z.number().nonnegative(),
    endTime: z.number().positive(),
    source: z.enum(['system', 'microphone']).optional(),
    timestamp: z.number().int().nonnegative().optional(),
    sampleRate: z.number().int().min(8_000).max(96_000).optional(),
    channels: z.number().int().min(1).max(2).optional(),
    samples: z.number().int().positive().max(5_760_000).optional(),
    ownership: LocalCaptureFenceSchema.optional(),
  })
  .refine((chunk) => chunk.endTime > chunk.startTime, {
    message: 'endTime must be after startTime',
    path: ['endTime'],
  })
  .superRefine((chunk, context) => {
    if (chunk.mimeType.toLowerCase() !== 'audio/x-float32') return;
    for (const key of ['source', 'timestamp', 'sampleRate', 'channels', 'samples'] as const) {
      if (chunk[key] === undefined) {
        context.addIssue({
          code: 'custom',
          message: `${key} is required for Float32 audio`,
          path: [key],
        });
      }
    }
  });

export type AudioChunkUpload = z.infer<typeof AudioChunkUploadSchema>;
export const LocalCaptureReleaseSchema = LocalCaptureFenceSchema.extend({
  terminalState: z.enum(['COMPLETED', 'CANCELLED']).default('CANCELLED'),
});

export const BotToLocalHandoffSchema = z.object({
  expectedGeneration: z.number().int().min(0),
});
export type LocalCaptureFence = z.infer<typeof LocalCaptureFenceSchema>;
export type LocalCaptureRelease = z.infer<typeof LocalCaptureReleaseSchema>;
export type BotToLocalHandoff = z.infer<typeof BotToLocalHandoffSchema>;
