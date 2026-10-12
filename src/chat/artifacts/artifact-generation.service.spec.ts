const streamTextMock = jest.fn();
const generateImageMock = jest.fn();

jest.mock('ai', () => ({
  ...jest.requireActual('ai'),
  streamText: (...args: unknown[]) => streamTextMock(...args),
  generateImage: (...args: unknown[]) => generateImageMock(...args),
}));

import { ArtifactGenerationService, type CreateArtifactRequest } from './artifact-generation.service';
import type { ArtifactStreamEvent } from './artifact.types';

function modelStream(chunks: string[], finishReason = 'stop') {
  return {
    fullStream: (async function* () {
      for (const text of chunks) {
        yield { type: 'text-delta', text };
      }
      yield { type: 'finish', finishReason };
    })(),
  };
}

describe('ArtifactGenerationService', () => {
  let insertedRows: Array<Record<string, unknown>>;
  let storage: {
    isEnabled: jest.Mock;
    put: jest.Mock;
    getText: jest.Mock;
  };
  let artifacts: { findOwned: jest.Mock };
  let config: Record<string, string | undefined>;
  let events: ArtifactStreamEvent[];
  let service: ArtifactGenerationService;

  const request = (overrides: Partial<CreateArtifactRequest> = {}): CreateArtifactRequest => ({
    userId: 'user-1',
    organizationId: 'org-1',
    conversationId: 'conv_1',
    toolCallId: 'tc-1',
    kind: 'html',
    title: 'Q3 plan',
    brief: 'Revenue 1.2M, three goals.',
    emit: (event) => events.push(event),
    ...overrides,
  });

  beforeEach(() => {
    streamTextMock.mockReset();
    generateImageMock.mockReset();
    insertedRows = [];
    events = [];
    config = {};
    storage = {
      isEnabled: jest.fn(() => true),
      put: jest.fn(async () => undefined),
      getText: jest.fn(async () => '<html><body>old</body></html>'),
    };
    artifacts = { findOwned: jest.fn(async () => null) };
    const db = {
      insert: jest.fn(() => ({
        values: (values: Record<string, unknown>) => ({
          returning: async () => {
            insertedRows.push(values);
            return [{ ...values, createdAt: new Date() }];
          },
        }),
      })),
    };
    service = new ArtifactGenerationService(
      { get: (key: string) => config[key] } as never,
      { db } as never,
      { getArtifactModel: () => 'model' } as never,
      storage as never,
      artifacts as never,
    );
  });

  it('streams HTML without the code fence and stores it as one object', async () => {
    streamTextMock.mockReturnValue(
      modelStream(['```html\n<!DOCTYPE html><html>', '<body>Q3</body></html>\n```']),
    );

    const summary = await service.createArtifact(request());

    expect(summary).toEqual(
      expect.objectContaining({
        kind: 'html',
        status: 'ready',
        mimeType: 'text/html',
        version: 1,
        hasFile: true,
      }),
    );
    expect(summary.artifactId).toMatch(/^art_/);
    const key = `artifacts/org-1/${summary.artifactId}/file.html`;
    expect(storage.put).toHaveBeenCalledWith(
      key,
      '<!DOCTYPE html><html><body>Q3</body></html>',
      'text/html; charset=utf-8',
    );
    expect(insertedRows[0]).toEqual(
      expect.objectContaining({ fileKey: key, sourceKey: key, status: 'ready' }),
    );

    const deltas = events.map((event) => event.artifact.delta ?? '').join('');
    expect(deltas).toBe('<!DOCTYPE html><html><body>Q3</body></html>');
    expect(events[0].artifact).toEqual(
      expect.objectContaining({ toolCallId: 'tc-1', status: 'generating', version: 1 }),
    );
    expect(events.at(-1)?.artifact).toEqual(
      expect.objectContaining({ status: 'ready', artifactId: summary.artifactId }),
    );
  });

  it('keeps only the HTML source for a PDF when Gotenberg is not configured', async () => {
    streamTextMock.mockReturnValue(modelStream(['<!DOCTYPE html><html><body>Print</body></html>']));

    const summary = await service.createArtifact(request({ kind: 'pdf' }));

    expect(summary).toEqual(
      expect.objectContaining({ status: 'ready', mimeType: 'application/pdf', hasFile: false }),
    );
    expect(insertedRows[0]).toEqual(
      expect.objectContaining({
        fileKey: null,
        sourceKey: `artifacts/org-1/${summary.artifactId}/source.html`,
      }),
    );
  });

  it('converts Markdown to a Word document and stores both', async () => {
    streamTextMock.mockReturnValue(modelStream(['# Plan\n\n- One\n- Two']));

    const summary = await service.createArtifact(request({ kind: 'docx' }));

    expect(summary.status).toBe('ready');
    expect(storage.put).toHaveBeenCalledWith(
      `artifacts/org-1/${summary.artifactId}/source.md`,
      '# Plan\n\n- One\n- Two',
      'text/markdown; charset=utf-8',
    );
    expect(storage.put).toHaveBeenCalledWith(
      `artifacts/org-1/${summary.artifactId}/file.docx`,
      expect.any(Buffer),
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
  });

  it('records an error row when image generation is not configured', async () => {
    const summary = await service.createArtifact(request({ kind: 'image' }));

    expect(summary).toEqual(
      expect.objectContaining({ status: 'error', kind: 'image', hasFile: false }),
    );
    expect(summary.error).toContain('AI_GATEWAY_API_KEY');
    expect(generateImageMock).not.toHaveBeenCalled();
    expect(insertedRows[0]).toEqual(
      expect.objectContaining({ status: 'error', error: summary.error }),
    );
    expect(events.at(-1)?.artifact.status).toBe('error');
  });

  it('refuses to revise a file the user does not own', async () => {
    const summary = await service.createArtifact(request({ reviseArtifactId: 'art_other' }));

    expect(artifacts.findOwned).toHaveBeenCalledWith('art_other', {
      userId: 'user-1',
      organizationId: 'org-1',
    });
    expect(summary.status).toBe('error');
    expect(streamTextMock).not.toHaveBeenCalled();
  });

  it('fails cleanly when the model runs out of output tokens', async () => {
    streamTextMock.mockReturnValue(modelStream(['<!DOCTYPE html><html><body>'], 'length'));

    const summary = await service.createArtifact(request());

    expect(summary.status).toBe('error');
    expect(summary.error).toContain('too long');
    expect(storage.put).not.toHaveBeenCalled();
  });
});
