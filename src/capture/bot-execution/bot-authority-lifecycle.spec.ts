import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('BOT authority lifecycle source contract', () => {
  const source = readFileSync(resolve(__dirname, 'bot-authority-lifecycle.service.ts'), 'utf8');

  it('keeps unsealing inside the fenced provider callback path', () => {
    expect(source).toContain('this.authorities.unseal');
    expect(source).toContain("ownership.state === 'RELEASING'");
    expect(source).toContain('return invokeProvider()');
    expect(source).not.toContain('requestPayload');
    expect(source).not.toContain('providerMetadata');
  });

  it('activates claimed BOT ownership or heartbeats an existing generation', () => {
    expect(source).toContain("ownership.state === 'CLAIMED'");
    expect(source).toContain('this.ownership.activate');
    expect(source).toContain('this.ownership.heartbeat');
    expect(source).toContain('botSessionId: command.sessionId');
  });
});
