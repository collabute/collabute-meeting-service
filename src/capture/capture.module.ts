import { forwardRef, Module } from '@nestjs/common';
import { InngestModule } from '../inngest/inngest.module';
import { InngestService } from '../inngest/inngest.service';
import { CaptureOwnershipRepository } from './ownership/ownership.repository';
import {
  CAPTURE_OWNERSHIP_REPOSITORY,
  CaptureOwnershipService,
} from './ownership/ownership.service';

/**
 * Desktop capture ownership: the lease that keeps one desktop installation
 * as the single writer for a meeting occurrence's on-device recording.
 */
@Module({
  imports: [forwardRef(() => InngestModule)],
  providers: [
    CaptureOwnershipRepository,
    { provide: CAPTURE_OWNERSHIP_REPOSITORY, useExisting: CaptureOwnershipRepository },
    {
      provide: CaptureOwnershipService,
      inject: [CAPTURE_OWNERSHIP_REPOSITORY, InngestService],
      useFactory: (repository: CaptureOwnershipRepository, inngest: InngestService) =>
        new CaptureOwnershipService(
          repository,
          {
            masterEnabled: process.env.CAPTURE_OWNERSHIP_ENABLED === 'true',
            shadowMode: process.env.CAPTURE_OWNERSHIP_SHADOW !== 'false',
          },
          inngest,
        ),
    },
  ],
  exports: [CaptureOwnershipService],
})
export class CaptureModule {}
