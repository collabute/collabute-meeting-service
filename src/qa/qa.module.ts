import { Module } from '@nestjs/common';
import { QaController } from './qa.controller';
import { QaService } from './qa.service';
import { AiModule } from '../ai';
import { TranscriptStoreModule } from '../transcript-store';
import { DatabaseModule } from '../database';
import { GatewayMemoryClient } from '../common';
import { FileProcessingModule } from '../file-processing/file-processing.module';
import { ChatModule } from '../chat/chat.module';
import { MeetingsModule } from '../meetings';

@Module({
  imports: [
    AiModule,
    TranscriptStoreModule,
    DatabaseModule,
    FileProcessingModule,
    ChatModule,
    MeetingsModule,
  ],
  controllers: [QaController],
  providers: [QaService, GatewayMemoryClient],
  exports: [QaService],
})
export class QaModule {}
