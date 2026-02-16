/**
 * Sanitize text input by trimming whitespace and removing potentially dangerous characters
 */
export function sanitizeText(text: string): string {
  return (
    text
      .trim()
      // Remove control characters (eslint no-control-regex: intentional allowlist)
      .replace(
        // eslint-disable-next-line no-control-regex
        /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g,
        '',
      )
      .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '') // Remove script tags
      .replace(/javascript:/gi, '') // Remove javascript: protocol
      .replace(/on\w+\s*=/gi, '')
  ); // Remove event handlers
}
