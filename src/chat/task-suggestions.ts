/**
 * Task service GET /suggestions returns `{ suggestions: TaskSuggestion[] }`.
 * Chat tools must store the array, never the wrapper object.
 */
export function unwrapTaskSuggestions(payload: unknown): unknown[] {
  if (Array.isArray(payload)) {
    return payload;
  }
  if (payload && typeof payload === 'object' && 'suggestions' in payload) {
    const nested = (payload as { suggestions: unknown }).suggestions;
    if (Array.isArray(nested)) {
      return nested;
    }
  }
  return [];
}
