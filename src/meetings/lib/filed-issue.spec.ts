import { filedIssueFromConnectorResult } from './filed-issue';

describe('filedIssueFromConnectorResult', () => {
  const url = 'https://linear.app/acme/issue/ENG-42/fix-the-redirect';

  it('reads the issue from structured content', () => {
    expect(
      filedIssueFromConnectorResult({
        structuredContent: { id: 'lin_1', identifier: 'ENG-42', url },
      }),
    ).toEqual({ externalTaskId: 'lin_1', externalTaskKey: 'ENG-42', externalTaskUrl: url });
  });

  it('reads the issue from JSON text content, nested or not', () => {
    expect(
      filedIssueFromConnectorResult({
        content: [{ type: 'text', text: JSON.stringify({ issue: { identifier: 'ENG-42', url } }) }],
      }),
    ).toEqual({ externalTaskId: null, externalTaskKey: 'ENG-42', externalTaskUrl: url });
  });

  it('takes the key from the link when only the link is given', () => {
    expect(filedIssueFromConnectorResult({ structuredContent: { url } })).toMatchObject({
      externalTaskKey: 'ENG-42',
      externalTaskUrl: url,
    });
  });

  it('finds the link in prose', () => {
    expect(
      filedIssueFromConnectorResult({
        content: [{ type: 'text', text: `Created ENG-42: ${url}` }],
      }),
    ).toEqual({ externalTaskId: null, externalTaskKey: 'ENG-42', externalTaskUrl: url });
  });

  it('returns empty fields when the result names no issue', () => {
    expect(filedIssueFromConnectorResult({ content: [{ type: 'text', text: 'Done' }] })).toEqual({
      externalTaskId: null,
      externalTaskKey: null,
      externalTaskUrl: null,
    });
    expect(filedIssueFromConnectorResult(null)).toEqual({
      externalTaskId: null,
      externalTaskKey: null,
      externalTaskUrl: null,
    });
  });
});
