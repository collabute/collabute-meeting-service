import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { safeRequestPath } from '../utils/safe-request-path';

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const request = ctx.getRequest<Request>();
    const response = ctx.getResponse<Response>();
    const path = safeRequestPath(request.url);

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message = 'Internal server error';
    let details: unknown;
    let code: string | undefined;
    let kind: string | undefined;
    let retryable: boolean | undefined;

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const exceptionResponse = exception.getResponse();
      if (typeof exceptionResponse === 'string') {
        message = exceptionResponse;
      } else if (typeof exceptionResponse === 'object' && exceptionResponse !== null) {
        const body = exceptionResponse as {
          code?: unknown;
          kind?: unknown;
          message?: unknown;
          details?: unknown;
          retryable?: unknown;
        };
        message = typeof body.message === 'string' ? body.message : exception.message;
        details = body.details;
        code = typeof body.code === 'string' ? body.code : undefined;
        kind = typeof body.kind === 'string' ? body.kind : undefined;
        retryable = typeof body.retryable === 'boolean' ? body.retryable : undefined;
      } else {
        message = exception.message;
      }
    } else if (exception instanceof Error) {
      message = 'Internal server error';
      this.logger.error(`Unhandled error: ${exception.message}`, exception.stack);
    }

    const isSafeCaptureEnvelope =
      typeof code === 'string' && /^CAPTURE_[A-Z0-9_]+$/.test(code) && typeof kind === 'string';
    if (status >= HttpStatus.INTERNAL_SERVER_ERROR && !isSafeCaptureEnvelope) {
      message = 'Internal server error';
      details = undefined;
      code = undefined;
      kind = undefined;
      retryable = undefined;
    }

    response.status(status).json({
      statusCode: status,
      ...(code === undefined ? {} : { code }),
      ...(kind === undefined ? {} : { kind }),
      message,
      ...(retryable === undefined ? {} : { retryable }),
      ...(details === undefined ? {} : { details }),
      timestamp: new Date().toISOString(),
      path,
    });
  }
}
