import { Module } from '@nestjs/common';
import { QaController } from './qa.controller';
import { QaService } from './qa.service';
import { AiModule } from '../ai';
import { TranscriptStoreModule } from '../transcript-store';
import { DatabaseModule } from '../database';

@Module({
  imports: [AiModule, TranscriptStoreModule, DatabaseModule],
  controllers: [QaController],
  providers: [QaService],
  exports: [QaService],
})
export class QaModule {}
