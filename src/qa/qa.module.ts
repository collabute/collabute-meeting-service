import { Module } from '@nestjs/common';
import { QaController } from './qa.controller';
import { QaService } from './qa.service';
import { AiModule } from '../ai';
import { TranscriptionModule } from '../transcription';

@Module({
  imports: [AiModule, TranscriptionModule],
  controllers: [QaController],
  providers: [QaService],
  exports: [QaService],
})
export class QaModule {}
