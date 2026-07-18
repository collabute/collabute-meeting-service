import { HttpException, HttpStatus } from '@nestjs/common';

export type CaptureApiErrorCode =
  | 'CAPTURE_DISABLED'
  | 'CAPTURE_FORBIDDEN'
  | 'CAPTURE_PLAN_REQUIRED'
  | 'CAPTURE_CONSENT_REQUIRED'
  | 'CAPTURE_CONSENT_REVOKED'
  | 'CAPTURE_INTEGRATION_DISCONNECTED'
  | 'CAPTURE_INVALID_REQUEST'
  | 'CAPTURE_INVALID_MEETING_URL'
  | 'CAPTURE_NOT_FOUND'
  | 'CAPTURE_CONFLICT'
  | 'CAPTURE_NOT_RETRYABLE'
  | 'CAPTURE_NOT_CANCELLABLE'
  | 'CAPTURE_NOT_REJOINABLE'
  | 'CAPTURE_TRANSIENT_FAILURE';

export type CaptureApiErrorKind =
  | 'disabled'
  | 'forbidden'
  | 'plan'
  | 'consent'
  | 'disconnected'
  | 'invalid'
  | 'not_found'
  | 'conflict'
  | 'transient';

const statusByKind: Record<CaptureApiErrorKind, HttpStatus> = {
  disabled: HttpStatus.SERVICE_UNAVAILABLE,
  forbidden: HttpStatus.FORBIDDEN,
  plan: HttpStatus.PAYMENT_REQUIRED,
  consent: HttpStatus.PRECONDITION_REQUIRED,
  disconnected: HttpStatus.PRECONDITION_FAILED,
  invalid: HttpStatus.BAD_REQUEST,
  not_found: HttpStatus.NOT_FOUND,
  conflict: HttpStatus.CONFLICT,
  transient: HttpStatus.SERVICE_UNAVAILABLE,
};

export class CaptureApiException extends HttpException {
  constructor(
    readonly code: CaptureApiErrorCode,
    readonly kind: CaptureApiErrorKind,
    message: string,
    details?: Readonly<Record<string, string>>,
  ) {
    super(
      { code, kind, message, retryable: kind === 'transient', ...(details ? { details } : {}) },
      statusByKind[kind],
    );
  }
}
