import {
  Body,
  Controller,
  Headers,
  HttpException,
  HttpStatus,
  Post,
} from '@nestjs/common';
import { z } from 'zod';
import { Public } from '../common';
import { ChatService } from './chat.service';
import type { UserContext } from './chat.types';

const PrepareBodySchema = z.object({
  userId: z.string().min(1),
  userEmail: z.string().email(),
  userName: z.string().nullable().optional(),
  organizationId: z.string().min(1),
  organizationName: z.string().nullable().optional(),
  blockerId: z.string().min(1),
  blockerTitle: z.string().min(1),
  blockerDescription: z.string().optional(),
  meetingId: z.string().optional(),
  meetingTitle: z.string().optional(),
  meetingDateLabel: z.string().optional(),
  projectId: z.string().min(1),
  projectName: z.string().optional(),
  provider: z.enum(['linear', 'jira']),
});

@Controller('internal/blocker-escalation')
export class BlockerEscalationInternalController {
  constructor(private readonly chatService: ChatService) {}

  @Post('prepare')
  @Public()
  async prepare(
    @Headers('x-internal-service-key') internalKey: string | undefined,
    @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    const expectedKey = process.env.INTERNAL_SERVICE_KEY;
    if (!expectedKey || !internalKey || internalKey !== expectedKey) {
      throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
    }

    const parsed = PrepareBodySchema.safeParse(body);
    if (!parsed.success) {
      throw new HttpException(
        parsed.error.issues.map((issue) => issue.message).join('; '),
        HttpStatus.BAD_REQUEST,
      );
    }

    const data = parsed.data;
    const userContext: UserContext = {
      userId: data.userId,
      userEmail: data.userEmail,
      userName: data.userName ?? null,
      organizationId: data.organizationId,
      organizationName: data.organizationName ?? null,
      role: 'member',
      permissions: [],
    };

    return this.chatService.prepareBlockerEscalation(userContext, {
      blockerId: data.blockerId,
      blockerTitle: data.blockerTitle,
      blockerDescription: data.blockerDescription,
      meetingId: data.meetingId,
      meetingTitle: data.meetingTitle,
      meetingDateLabel: data.meetingDateLabel,
      projectId: data.projectId,
      projectName: data.projectName,
      provider: data.provider === 'jira' ? 'JIRA' : 'LINEAR',
    });
  }
}
