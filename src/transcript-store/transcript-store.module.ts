import { Module } from '@nestjs/common';
import { TranscriptStoreService } from './transcript-store.service';
import { DatabaseModule } from '../database';

@Module({
  imports: [DatabaseModule],
  providers: [TranscriptStoreService],
  exports: [TranscriptStoreService],
})
export class TranscriptStoreModule {}
