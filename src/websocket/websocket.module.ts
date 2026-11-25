import { Module, forwardRef } from '@nestjs/common';
import { AppWebSocketGateway } from './websocket.gateway';
import { WebSocketService } from './websocket.service';
import { TranscriptionModule } from '../transcription/transcription.module';
import { MeetingsModule } from '../meetings';
import { AudioModule } from '../audio/audio.module';
import { CaptureModule } from '../capture/capture.module';
import { ClientToolsModule } from '../chat/client-tools/client-tools.module';
import { BrowserSpeakerAttributionModule } from '../speaker-attribution/browser-speaker-attribution.module';

@Module({
  imports: [
    // These two branches reach Capture -> Calendar -> WebSocket.  They must
    // stay lazy at the module boundary; evaluating either eagerly recreates
    // the production bootstrap cycle before Nest has a chance to resolve it.
    forwardRef(() => TranscriptionModule),
    forwardRef(() => AudioModule),
    forwardRef(() => CaptureModule),
    forwardRef(() => MeetingsModule),
    ClientToolsModule,
    BrowserSpeakerAttributionModule,
  ],
  providers: [AppWebSocketGateway, WebSocketService],
  exports: [WebSocketService],
})
export class WebSocketModule {}
