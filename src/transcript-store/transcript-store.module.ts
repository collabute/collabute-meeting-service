import { Module } from '@nestjs/common';
import { TranscriptStoreService } from './transcript-store.service';

@Module({
  providers: [TranscriptStoreService],
  exports: [TranscriptStoreService],
})
export class TranscriptStoreModule {}
