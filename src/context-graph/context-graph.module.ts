import { Global, Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module';
import { ContextGraphPublisherService } from './context-graph-publisher.service';
import { DecisionExtractorService } from './decision-extractor.service';
import { GatewayMemoryClient } from '../common';

@Global()
@Module({
  imports: [AiModule],
  providers: [
    ContextGraphPublisherService,
    DecisionExtractorService,
    GatewayMemoryClient,
  ],
  exports: [
    ContextGraphPublisherService,
    DecisionExtractorService,
    GatewayMemoryClient,
  ],
})
export class ContextGraphModule {}
