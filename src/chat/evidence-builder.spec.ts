import type { MemoryInjectionResponse } from '../common/clients/gateway-memory.client';
import { CORE_MEMORY_HEADING } from './core-system-prompt';
import { EvidenceBuilder } from './evidence-builder';

const memory: MemoryInjectionResponse = {
  systemPromptAddendum:
    'Remembered about this user:\n- For the daily attention brief, prefer a concise executive report.',
  structuredContext: {},
  confidence: 0.6,
  sources: [],
  memories: [],
  userContext: null,
};

describe('EvidenceBuilder.buildPromptSection', () => {
  it('keeps the usual heading unless one is given', () => {
    const section = new EvidenceBuilder().addFromMemory(memory).buildPromptSection();
    expect(section.split('\n')[0]).toBe('## Evidence (use this to skip redundant tool calls)');
    expect(section).toContain('- For the daily attention brief');
  });

  it('puts what is remembered under the heading the core route gives it', () => {
    const section = new EvidenceBuilder()
      .addFromMemory(memory)
      .buildPromptSection({ heading: CORE_MEMORY_HEADING });
    expect(section.startsWith(`${CORE_MEMORY_HEADING}\n`)).toBe(true);
    expect(section).not.toContain('## Evidence');
    expect(section).toContain('- For the daily attention brief');
  });

  it('is empty when there is nothing to show', () => {
    expect(new EvidenceBuilder().buildPromptSection({ heading: CORE_MEMORY_HEADING })).toBe('');
  });
});
