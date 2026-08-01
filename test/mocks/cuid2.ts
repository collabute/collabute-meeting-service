let sequence = 0;

export function createId(): string {
  sequence += 1;
  return `test_cuid_${sequence}`;
}

export function init(): () => string {
  return createId;
}

export function getConstants(): Record<string, number> {
  return {};
}

export function isCuid(value: string): boolean {
  return value.startsWith('test_cuid_');
}
