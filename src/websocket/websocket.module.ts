import { Module, forwardRef } from '@nestjs/common';
import { AppWebSocketGateway } from './websocket.gateway';
import { WebSocketService } from './websocket.service';
import { TranscriptionModule } from '../transcription';
import { MeetingsModule } from '../meetings';

@Module({
  imports: [TranscriptionModule, forwardRef(() => MeetingsModule)],
  providers: [AppWebSocketGateway, WebSocketService],
  exports: [WebSocketService],
})
export class WebSocketModule {}
