import { Global, Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module';
import { ContextGraphPublisherService } from './context-graph-publisher.service';
import { DecisionExtractorService } from './decision-extractor.service';

@Global()
@Module({
  imports: [AiModule],
  providers: [ContextGraphPublisherService, DecisionExtractorService],
  exports: [ContextGraphPublisherService, DecisionExtractorService],
})
export class ContextGraphModule {}
