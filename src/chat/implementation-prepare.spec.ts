import { implementationWorkTitle } from './implementation-prepare';

describe('implementationWorkTitle', () => {
  it('prefers title over prompt', () => {
    expect(implementationWorkTitle({ title: 'Add typecheck', prompt: 'longer prompt' })).toBe(
      'Add typecheck',
    );
  });

  it('uses the first prompt line when title is empty', () => {
    expect(implementationWorkTitle({ prompt: 'Fix login\nMore detail' })).toBe('Fix login');
  });

  it('returns null when title and prompt are empty', () => {
    expect(implementationWorkTitle({})).toBeNull();
    expect(implementationWorkTitle({ title: '  ', prompt: '' })).toBeNull();
  });
});
