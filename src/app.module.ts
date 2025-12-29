import { Module } from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';
import { ConfigModule } from './config';
import { DatabaseModule } from './database';
import { RedisModule } from './redis';
import { CommonModule } from './common';
import { MeetingsModule } from './meetings';
import { TranscriptionModule } from './transcription';
import { AudioModule } from './audio';
import { InngestModule } from './inngest';
import { AppController } from './app.controller';

@Module({
  imports: [
    ThrottlerModule.forRoot([
      {
        name: 'short',
        ttl: 1000,
        limit: 10,
      },
      {
        name: 'medium',
        ttl: 10000,
        limit: 50,
      },
      {
        name: 'long',
        ttl: 60000,
        limit: 200,
      },
    ]),
    ConfigModule,
    DatabaseModule,
    RedisModule,
    CommonModule,
    MeetingsModule,
    TranscriptionModule,
    AudioModule,
    InngestModule,
  ],
  controllers: [AppController],
})
export class AppModule {}
