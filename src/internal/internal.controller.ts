import {
  Controller,
  Post,
  Body,
  Headers,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Public } from '../common';
import { WebSocketService } from '../websocket/websocket.service';

interface EmitInboxNotificationBody {
  userId: string;
  notification: {
    id: string;
    title: string;
    description: string | null;
    type: string;
    sourceType: string | null;
    sourceId: string | null;
    actionUrl: string | null;
    read: boolean;
    createdAt: string;
    metadata: Record<string, unknown> | null;
  };
}

/**
 * Internal endpoint for task-service to trigger WebSocket emit.
 * Task-service creates notification via gateway, then calls this to push to desktop.
 */
@Controller('internal')
export class InternalController {
  constructor(
    private readonly configService: ConfigService,
    private readonly websocket: WebSocketService,
  ) {}

  @Post('emit-inbox-notification')
  @Public()
  async emitInboxNotification(
    @Headers('x-internal-key') internalKey: string | undefined,
    @Body() body: EmitInboxNotificationBody,
  ): Promise<{ success: boolean }> {
    const expectedKey = this.configService.get<string>('INTERNAL_SERVICE_KEY');
    if (!expectedKey || !internalKey || internalKey !== expectedKey) {
      throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
    }

    if (!body.userId || !body.notification) {
      throw new HttpException(
        'userId and notification required',
        HttpStatus.BAD_REQUEST,
      );
    }

    this.websocket.emitInboxNotification(body.userId, body.notification);
    return { success: true };
  }
}
