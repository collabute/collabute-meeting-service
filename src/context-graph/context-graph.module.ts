import { Global, Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module';
import { ContextGraphPublisherService } from './context-graph-publisher.service';
import { DecisionExtractorService } from './decision-extractor.service';
import { ActionDetectorService } from './action-detector.service';
import { GatewayMemoryClient } from '../common';

@Global()
@Module({
  imports: [AiModule],
  providers: [
    ContextGraphPublisherService,
    DecisionExtractorService,
    ActionDetectorService,
    GatewayMemoryClient,
  ],
  exports: [
    ContextGraphPublisherService,
    DecisionExtractorService,
    ActionDetectorService,
    GatewayMemoryClient,
  ],
})
export class ContextGraphModule {}
