import { HttpException, HttpStatus } from '@nestjs/common';
import type { ArgumentsHost } from '@nestjs/common';
import { HttpExceptionFilter } from './http-exception.filter';

describe('HttpExceptionFilter', () => {
  let filter: HttpExceptionFilter;
  let mockResponse: {
    status: jest.Mock;
    json: jest.Mock;
  };
  let mockRequest: {
    url: string;
  };

  beforeEach(() => {
    filter = new HttpExceptionFilter();
    mockResponse = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    mockRequest = {
      url: '/api/meetings/test',
    };
  });

  const createMockHost = (): ArgumentsHost =>
    ({
      switchToHttp: () => ({
        getResponse: () => mockResponse,
        getRequest: () => mockRequest,
      }),
    }) as never;

  it('sanitizes unhandled errors', () => {
    filter.catch(new Error('relation "meetings" does not exist'), createMockHost());

    expect(mockResponse.status).toHaveBeenCalledWith(500);
    expect(mockResponse.json).toHaveBeenCalledWith({
      statusCode: 500,
      message: 'Internal server error',
      timestamp: expect.any(String),
      path: '/api/meetings/test',
    });
  });

  it('sanitizes 5xx HttpException messages and details', () => {
    filter.catch(
      new HttpException(
        {
          message: 'duplicate key value violates unique constraint "meetings_pkey"',
          details: { table: 'meetings' },
        },
        HttpStatus.INTERNAL_SERVER_ERROR,
      ),
      createMockHost(),
    );

    expect(mockResponse.status).toHaveBeenCalledWith(500);
    expect(mockResponse.json).toHaveBeenCalledWith({
      statusCode: 500,
      message: 'Internal server error',
      timestamp: expect.any(String),
      path: '/api/meetings/test',
    });
  });

  it('preserves safe 4xx messages and details', () => {
    filter.catch(
      new HttpException(
        {
          message: 'Meeting not found',
          details: { id: 'meeting_123' },
        },
        HttpStatus.NOT_FOUND,
      ),
      createMockHost(),
    );

    expect(mockResponse.status).toHaveBeenCalledWith(404);
    expect(mockResponse.json).toHaveBeenCalledWith({
      statusCode: 404,
      message: 'Meeting not found',
      details: { id: 'meeting_123' },
      timestamp: expect.any(String),
      path: '/api/meetings/test',
    });
  });
});
