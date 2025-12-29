import { Module } from '@nestjs/common';
import { AudioService } from './audio.service';
import { AudioStorageService } from './audio-storage.service';
import { AudioController } from './audio.controller';

@Module({
  controllers: [AudioController],
  providers: [AudioService, AudioStorageService],
  exports: [AudioService, AudioStorageService],
})
export class AudioModule {}
