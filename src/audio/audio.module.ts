import { forwardRef, Module } from '@nestjs/common';
import { AudioService } from './audio.service';
import { AudioStorageService } from './audio-storage.service';
import { RoomAudioRecorderService } from './room-audio-recorder.service';
import { RoomAudioStorageService } from './room-audio-storage.service';
import { AudioController } from './audio.controller';
import { TranscriptionModule } from '../transcription/transcription.module';
import { MeetingAccessModule } from '../meetings/meeting-access.module';
import { CaptureModule } from '../capture/capture.module';

@Module({
  imports: [
    forwardRef(() => TranscriptionModule),
    MeetingAccessModule,
    forwardRef(() => CaptureModule),
  ],
  controllers: [AudioController],
  providers: [AudioService, AudioStorageService, RoomAudioStorageService, RoomAudioRecorderService],
  exports: [AudioService, AudioStorageService, RoomAudioRecorderService],
})
export class AudioModule {}
