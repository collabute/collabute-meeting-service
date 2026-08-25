import { unwrapTaskSuggestions } from './task-suggestions';

describe('unwrapTaskSuggestions', () => {
  it('returns a raw array unchanged', () => {
    const items = [{ id: 'sug_1' }];
    expect(unwrapTaskSuggestions(items)).toBe(items);
  });

  it('unwraps the task-service list envelope', () => {
    const items = [{ id: 'sug_1' }, { id: 'sug_2' }];
    expect(unwrapTaskSuggestions({ suggestions: items })).toBe(items);
  });

  it('returns an empty list for missing or invalid payloads', () => {
    expect(unwrapTaskSuggestions(null)).toEqual([]);
    expect(unwrapTaskSuggestions({ suggestions: { suggestions: [] } })).toEqual(
      [],
    );
    expect(unwrapTaskSuggestions({ count: 3 })).toEqual([]);
  });
});
