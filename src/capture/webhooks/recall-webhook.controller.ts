import { BadRequestException, Body, Controller, Headers, HttpCode, Post } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from '../../common/decorators/public.decorator';
import { RecallWebhookService } from './recall-webhook.service';

@Controller('capture/webhooks')
export class RecallWebhookController {
  constructor(private readonly webhookService: RecallWebhookService) {}

  @Post('recall')
  @HttpCode(202)
  @Public()
  @SkipThrottle({ short: true, medium: true, long: true })
  async receive(
    @Body() body: unknown,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    if (!Buffer.isBuffer(body)) throw new BadRequestException('Recall webhook requires a raw body');
    return this.webhookService.ingest(body, headers);
  }
}
