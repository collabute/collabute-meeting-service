import { timingSafeEqual } from 'node:crypto';
import { Body, Controller, Headers, HttpException, HttpStatus, Post } from '@nestjs/common';
import { z } from 'zod';
import { Public } from '../common';
import { MeetingPrepService, type ClaimChatAnswerResult } from './meeting-prep.service';

const ClaimAnswerBodySchema = z.object({
  organizationId: z.string().min(1),
  userId: z.string().min(1),
  text: z.string().trim().min(1).max(4_000),
  receivedAt: z.string().datetime(),
  /** When the user's previous message arrived; only the first reply after the question claims it. */
  previousInboundAt: z.string().datetime().optional(),
  channel: z.literal('imessage'),
});

function isValidServiceKey(provided: string | undefined, expected: string | undefined): boolean {
  if (!provided || !expected) return false;
  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);
  return (
    providedBuffer.length === expectedBuffer.length &&
    timingSafeEqual(providedBuffer, expectedBuffer)
  );
}

/** Called by communication-service when a chat reply may answer a prep question. */
@Controller('internal/prep-reports')
export class MeetingPrepInternalController {
  constructor(private readonly meetingPrep: MeetingPrepService) {}

  @Post('claim-answer')
  @Public()
  async claimAnswer(
    @Headers('x-internal-service-key') internalKey: string | undefined,
    @Body() body: unknown,
  ): Promise<ClaimChatAnswerResult> {
    if (!isValidServiceKey(internalKey, process.env.INTERNAL_SERVICE_KEY)) {
      throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
    }

    const parsed = ClaimAnswerBodySchema.safeParse(body);
    if (!parsed.success) {
      throw new HttpException(
        parsed.error.issues.map((issue) => issue.message).join('; '),
        HttpStatus.BAD_REQUEST,
      );
    }

    return this.meetingPrep.claimChatAnswer({
      ...parsed.data,
      receivedAt: new Date(parsed.data.receivedAt),
      previousInboundAt: parsed.data.previousInboundAt
        ? new Date(parsed.data.previousInboundAt)
        : undefined,
    });
  }
}
