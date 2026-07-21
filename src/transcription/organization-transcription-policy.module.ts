import { Module } from '@nestjs/common';
import { OrganizationTranscriptionPolicyService } from './organization-transcription-policy.service';

@Module({
  providers: [OrganizationTranscriptionPolicyService],
  exports: [OrganizationTranscriptionPolicyService],
})
export class OrganizationTranscriptionPolicyModule {}
