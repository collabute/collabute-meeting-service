import { Module } from '@nestjs/common';
import { QaController } from './qa.controller';
import { QaService } from './qa.service';
import { AiModule } from '../ai';
import { TranscriptStoreModule } from '../transcript-store';
import { DatabaseModule } from '../database';
import { GatewayMemoryClient } from '../common';

@Module({
  imports: [AiModule, TranscriptStoreModule, DatabaseModule],
  controllers: [QaController],
  providers: [QaService, GatewayMemoryClient],
  exports: [QaService],
})
export class QaModule {}
