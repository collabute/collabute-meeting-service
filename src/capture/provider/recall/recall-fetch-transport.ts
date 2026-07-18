import type { CaptureHttpRequest, CaptureHttpResponse, CaptureHttpTransport } from './recall.types';

/** Runtime transport. Construction is side-effect free; requests happen only through provider methods. */
export class RecallFetchTransport implements CaptureHttpTransport {
  constructor(private readonly fetcher: typeof fetch = globalThis.fetch) {
    if (typeof fetcher !== 'function') throw new Error('Recall HTTP transport is unavailable');
  }

  async request<T>(request: CaptureHttpRequest): Promise<CaptureHttpResponse<T>> {
    const response = await this.fetcher(request.url, {
      method: request.method,
      headers: request.headers,
      ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      signal: request.signal,
    });
    let body: T | undefined;
    if (response.status !== 204) {
      const text = await response.text();
      if (text) {
        try {
          body = JSON.parse(text) as T;
        } catch {
          body = undefined;
        }
      }
    }
    return {
      status: response.status,
      headers: Object.fromEntries(response.headers.entries()),
      ...(body === undefined ? {} : { body }),
    };
  }
}
