import { Module } from '@nestjs/common';
import { FileProcessingService } from './file-processing.service';
import { TranscriptionModule } from '../transcription/transcription.module';

@Module({
  imports: [TranscriptionModule],
  providers: [FileProcessingService],
  exports: [FileProcessingService],
})
export class FileProcessingModule {}
