import { Module } from '@nestjs/common';
import { QaController } from './qa.controller';
import { QaService } from './qa.service';
import { AiModule } from '../ai';
import { TranscriptStoreModule } from '../transcript-store';
import { DatabaseModule } from '../database';
import { GatewayMemoryClient } from '../common';
import { FileProcessingModule } from '../file-processing/file-processing.module';
import { ChatModule } from '../chat/chat.module';

@Module({
  imports: [
    AiModule,
    TranscriptStoreModule,
    DatabaseModule,
    FileProcessingModule,
    ChatModule,
  ],
  controllers: [QaController],
  providers: [QaService, GatewayMemoryClient],
  exports: [QaService],
})
export class QaModule {}
