import {
  MEMORY_INDEX_PROMPT_MAX_BYTES,
  buildMemoryIndexPromptSection,
} from './memory-index-prompt';

function entry(i: number) {
  return {
    name: `memory-${i}`,
    type: 'preference',
    description: `Something the user said about topic ${i}, kept for later turns`,
  };
}

describe('buildMemoryIndexPromptSection', () => {
  it('lists each memory on one line under the heading', () => {
    const section = buildMemoryIndexPromptSection({
      entries: [
        { name: 'prefers-mornings', type: 'preference', description: 'Likes\nmorning meetings' },
        { name: 'works-on-billing', type: 'context', description: '' },
      ],
      text: '',
      total: 2,
      truncated: false,
    });

    expect(section).toBe(
      [
        '## Things you remember about this user (use memory_read for details)',
        '- prefers-mornings (preference): Likes morning meetings',
        '- works-on-billing (context)',
      ].join('\n'),
    );
  });

  it('returns null without an index or entries', () => {
    expect(buildMemoryIndexPromptSection(undefined)).toBeNull();
    expect(
      buildMemoryIndexPromptSection({ entries: [], text: '', total: 0, truncated: false }),
    ).toBeNull();
  });

  it('stays within about 4 KB and says how many were left out', () => {
    const entries = Array.from({ length: 200 }, (_, i) => entry(i));
    const section = buildMemoryIndexPromptSection({
      entries,
      text: '',
      total: 250,
      truncated: true,
    });

    expect(section).not.toBeNull();
    expect(Buffer.byteLength(section!, 'utf8')).toBeLessThanOrEqual(MEMORY_INDEX_PROMPT_MAX_BYTES);
    const shown = section!.split('\n').filter((line) => line.startsWith('- memory-')).length;
    expect(shown).toBeGreaterThan(10);
    expect(shown).toBeLessThan(200);
    expect(section).toContain(`…and ${250 - shown} more not shown (list them all with memory_list).`);
  });

  it('clips a long description', () => {
    const section = buildMemoryIndexPromptSection({
      entries: [{ name: 'long', type: 'fact', description: 'x'.repeat(5000) }],
      text: '',
      total: 1,
      truncated: false,
    });

    expect(section!.split('\n')[1].length).toBeLessThan(260);
  });
});
