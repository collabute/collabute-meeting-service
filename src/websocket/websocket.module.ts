import { Module, forwardRef } from '@nestjs/common';
import { AppWebSocketGateway } from './websocket.gateway';
import { WebSocketService } from './websocket.service';
import { TranscriptionModule } from '../transcription';
import { MeetingsModule } from '../meetings';
import { AudioModule } from '../audio/audio.module';
import { CaptureModule } from '../capture/capture.module';

@Module({
  imports: [
    TranscriptionModule,
    AudioModule,
    forwardRef(() => CaptureModule),
    forwardRef(() => MeetingsModule),
  ],
  providers: [AppWebSocketGateway, WebSocketService],
  exports: [WebSocketService],
})
export class WebSocketModule {}
