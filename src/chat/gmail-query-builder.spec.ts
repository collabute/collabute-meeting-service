import { normalizeGmailSearchQuery } from './gmail-query-builder';

describe('normalizeGmailSearchQuery', () => {
  it('builds an OR group for keyword lists with filters', () => {
    const query =
      'transaction receipt payment invoice order confirmation newer_than:7d';

    const result = normalizeGmailSearchQuery(query);

    expect(result).toBe(
      '(transaction OR receipt OR payment OR invoice OR order OR confirmation) newer_than:7d',
    );
  });

  it('keeps boolean queries unchanged', () => {
    const query = '(receipt OR invoice) newer_than:7d';

    const result = normalizeGmailSearchQuery(query);

    expect(result).toBe(query);
  });

  it('keeps single-keyword queries unchanged', () => {
    const query = 'invoice newer_than:7d';

    const result = normalizeGmailSearchQuery(query);

    expect(result).toBe(query);
  });
});
