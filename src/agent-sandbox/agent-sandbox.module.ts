import { Module } from '@nestjs/common';
import { ChatModule } from '../chat/chat.module';
import { AgentSandboxController } from './agent-sandbox.controller';

/** The cloud browser API. The service lives in ChatModule, whose agent uses it. */
@Module({
  imports: [ChatModule],
  controllers: [AgentSandboxController],
})
export class AgentSandboxModule {}
