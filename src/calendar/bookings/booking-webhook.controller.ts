import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpException,
  HttpStatus,
  Post,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Public } from '../../common';
import { BookingSyncService, isBookingProvider } from './booking-sync.service';

interface BookingWebhookBody {
  provider?: unknown;
  connectionId?: unknown;
  userId?: unknown;
  organizationId?: unknown;
  payload?: unknown;
}

@Controller('calendar')
export class BookingWebhookController {
  constructor(
    private readonly bookingSync: BookingSyncService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * POST /calendar/internal/booking-webhook
   * Gateway-forwarded Calendly / Cal.com webhook (signature already verified).
   * Acks once the delivery is validated and queued; processing is idempotent.
   */
  @Post('internal/booking-webhook')
  @Public()
  @HttpCode(HttpStatus.ACCEPTED)
  async handleBookingWebhook(
    @Headers('x-internal-service-key') serviceKey: string | undefined,
    @Body() body: BookingWebhookBody | undefined,
  ): Promise<{ accepted: boolean; queued: boolean; reason?: string }> {
    const expectedKey = this.configService.get<string>('INTERNAL_SERVICE_KEY');
    if (!expectedKey || serviceKey !== expectedKey) {
      throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
    }
    if (
      !body ||
      !isBookingProvider(body.provider) ||
      typeof body.connectionId !== 'string' ||
      !body.connectionId ||
      typeof body.userId !== 'string' ||
      !body.userId
    ) {
      throw new HttpException(
        'provider, connectionId and userId are required',
        HttpStatus.BAD_REQUEST,
      );
    }

    return this.bookingSync.acceptWebhook({
      provider: body.provider,
      connectionId: body.connectionId,
      userId: body.userId,
      organizationId: typeof body.organizationId === 'string' ? body.organizationId : null,
      payload: body.payload,
    });
  }
}
