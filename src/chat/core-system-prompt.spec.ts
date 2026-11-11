import {
  buildCoreCapabilityIndex,
  buildCoreSystemPromptBase,
  CORE_CHAT_SYSTEM_PROMPT,
} from './core-system-prompt';

describe('core system prompt', () => {
  const prompt = buildCoreSystemPromptBase({
    userName: 'Sam Carter',
    userEmail: 'sam@example.com',
    organizationName: 'Northwind',
    currentDateTime: 'Wednesday, November 11, 2026 at 5:00 PM (Asia/Dubai, UTC+04:00)',
    environment: '## Your setup\n- Browser: none connected.',
    conditionalSections: '## Creating Files\n- Call createArtifact only when asked for a file.',
  });

  it('fills every placeholder', () => {
    expect(prompt).not.toMatch(/\{\{[a-zA-Z]+\}\}/);
    expect(prompt).toContain("You are Flow, Sam Carter's assistant inside Collabute");
    expect(prompt).toContain('Sam Carter (sam@example.com) at Northwind');
    expect(prompt).toContain('Current time: Wednesday, November 11, 2026 at 5:00 PM');
  });

  it('puts the setup before the working rules and the tool rules last', () => {
    const setup = prompt.indexOf('## Your setup');
    const work = prompt.indexOf('## How to work');
    const write = prompt.indexOf('## How to write');
    const files = prompt.indexOf('## Creating Files');

    expect(setup).toBeGreaterThan(0);
    expect(work).toBeGreaterThan(setup);
    expect(write).toBeGreaterThan(work);
    expect(files).toBeGreaterThan(write);
  });

  it('ends cleanly when there are no tool rules', () => {
    const bare = buildCoreSystemPromptBase({
      userName: 'Sam',
      userEmail: 'sam@example.com',
      organizationName: 'Northwind',
      currentDateTime: 'now',
      environment: '## Your setup',
      conditionalSections: '',
    });

    expect(bare.endsWith('the quickest way to settle it.')).toBe(true);
  });

  it('does not describe a product-management copilot', () => {
    expect(CORE_CHAT_SYSTEM_PROMPT).not.toMatch(/product manage|copilot|what to build next/i);
  });

  it('points at search_tools for the rest without telling the model to search before saying no', () => {
    const index = buildCoreCapabilityIndex(['Vercel deployments & billing', 'Slack']);

    expect(index).toContain('More are registered for: Vercel deployments & billing, Slack.');
    expect(index).toContain('`search_tools`');
    expect(index).not.toMatch(/never tell the user/i);
  });
});
