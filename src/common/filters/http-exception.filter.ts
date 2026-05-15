import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from "@nestjs/common";
import type { Request, Response } from "express";

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const request = ctx.getRequest<Request>();
    const response = ctx.getResponse<Response>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message = "Internal server error";
    let details: unknown;

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const exceptionResponse = exception.getResponse();
      if (typeof exceptionResponse === "string") {
        message = exceptionResponse;
      } else if (
        typeof exceptionResponse === "object" &&
        exceptionResponse !== null
      ) {
        const body = exceptionResponse as {
          message?: unknown;
          details?: unknown;
        };
        message =
          typeof body.message === "string" ? body.message : exception.message;
        details = body.details;
      } else {
        message = exception.message;
      }
    } else if (exception instanceof Error) {
      message = "Internal server error";
      this.logger.error(
        `Unhandled error: ${exception.message}`,
        exception.stack,
      );
    }

    if (status >= HttpStatus.INTERNAL_SERVER_ERROR) {
      message = "Internal server error";
      details = undefined;
    }

    response.status(status).json({
      statusCode: status,
      message,
      ...(details === undefined ? {} : { details }),
      timestamp: new Date().toISOString(),
      path: request.url,
    });
  }
}
