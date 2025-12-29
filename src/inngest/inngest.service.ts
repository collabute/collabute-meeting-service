import { Injectable, Logger } from '@nestjs/common';
import { inngest } from './inngest.client';
import type { MeetingProcessingData } from './inngest.types';

@Injectable()
export class InngestService {
  private readonly logger = new Logger(InngestService.name);
  readonly client = inngest;

  async triggerMeetingProcessing(data: MeetingProcessingData): Promise<void> {
    this.logger.log(`Triggering meeting processing: ${data.meetingId}`);
    await this.client.send({
      name: 'meeting/processing.started',
      data,
    });
  }
}
