import { WS_MAX_HTTP_BUFFER_SIZE, withWsBufferSize } from './redis-io.adapter';

describe('socket server options', () => {
  it('lets a client send an 8 MB message, for a Mac screenshot in one ack', () => {
    expect(WS_MAX_HTTP_BUFFER_SIZE).toBe(8 * 1024 * 1024);
    expect(withWsBufferSize()).toEqual({ maxHttpBufferSize: WS_MAX_HTTP_BUFFER_SIZE });
    expect(withWsBufferSize({ path: '/socket.io', maxHttpBufferSize: 1e6 } as never)).toEqual({
      path: '/socket.io',
      maxHttpBufferSize: WS_MAX_HTTP_BUFFER_SIZE,
    });
    // A larger limit set elsewhere is kept.
    expect(withWsBufferSize({ maxHttpBufferSize: 2 * WS_MAX_HTTP_BUFFER_SIZE } as never)).toEqual({
      maxHttpBufferSize: 2 * WS_MAX_HTTP_BUFFER_SIZE,
    });
  });
});
