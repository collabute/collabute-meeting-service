const MAX_LOGGED_PATH_LENGTH = 2048;

export function safeRequestPath(value?: string | null): string {
  if (!value) return '/';
  let pathname: string;
  try {
    pathname = new URL(value, 'http://service.invalid').pathname;
  } catch {
    pathname = value.split(/[?#]/, 1)[0] || '/';
  }
  return pathname.replace(/[\r\n\t]/g, '').slice(0, MAX_LOGGED_PATH_LENGTH) || '/';
}
