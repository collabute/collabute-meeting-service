export function isMissingDatabaseColumn(error: unknown, columnName: string): boolean {
  const message =
    error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();

  return message.includes(columnName.toLowerCase()) && message.includes('column');
}

export function isCalendarEventsSchemaMismatch(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();

  return (
    message.includes('calendar_events') &&
    (message.includes('column') || message.includes('does not exist'))
  );
}
