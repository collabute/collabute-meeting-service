import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VM_SETUP_SCRIPT } from './vm-setup';

/** The heredoc between `<<'NAME'` and the closing NAME line. */
function heredoc(name: string): string {
  const match = new RegExp(`<<'${name}'\\n([\\s\\S]*?)\\n${name}\\n`).exec(VM_SETUP_SCRIPT);
  if (!match) throw new Error(`No ${name} heredoc`);
  return match[1];
}

describe('VM setup script', () => {
  it('writes a DevTools proxy that node can parse', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdp-proxy-'));
    const file = join(dir, 'cdp-proxy.mjs');
    writeFileSync(file, heredoc('JS'));
    expect(() => execFileSync(process.execPath, ['--check', file])).not.toThrow();
  });

  it('keeps HTTP line endings as escapes, not raw line breaks', () => {
    const proxy = heredoc('JS');
    expect(proxy).not.toContain('\r');
    expect(proxy).toContain('HTTP/1.1 403 Forbidden\\r\\n\\r\\n');
  });

  it('passes bash syntax', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vm-setup-'));
    const file = join(dir, 'setup.sh');
    writeFileSync(file, VM_SETUP_SCRIPT);
    expect(() => execFileSync('bash', ['-n', file])).not.toThrow();
  });
});
