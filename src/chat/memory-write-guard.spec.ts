import {
  MemoryWriteGuard,
  memoryNamesFromListResult,
  memoryWriteTargetName,
  toolOutputTaintsTurn,
} from './memory-write-guard';

describe('toolOutputTaintsTurn', () => {
  it.each([
    'getMeetingTranscript',
    'searchMeetings',
    'gmailGetMessage',
    'linear_get_issue',
    'linear_some_future_tool',
    'fetchWebPage',
    'webSearch',
    'browserReadPage',
    'getSlackThreadReplies',
    'searchCompanyBrain',
  ])('treats %s output as outside content', (toolName) => {
    expect(toolOutputTaintsTurn(toolName)).toBe(true);
  });

  it.each([
    'memory_list',
    'memory_read',
    'memory_write',
    'memory_delete',
    'search_tools',
    'load_tools',
  ])('does not treat %s output as outside content', (toolName) => {
    expect(toolOutputTaintsTurn(toolName)).toBe(false);
  });
});

describe('MemoryWriteGuard', () => {
  it('lets other tools through untouched', async () => {
    const guard = new MemoryWriteGuard({
      taintedBy: 'documents',
      unattended: true,
    });

    await expect(guard.check('memory_read', { name: 'x' })).resolves.toBeNull();
    await expect(guard.check('prepareCreateTask', {})).resolves.toBeNull();
  });

  it('refuses every memory change in an unattended run', async () => {
    const guard = new MemoryWriteGuard({ unattended: true });

    await expect(guard.check('memory_write', { title: 'x' })).resolves.toMatchObject({
      reason: 'unattended',
      needsUserConfirmation: false,
    });
    await expect(guard.check('memory_delete', { name: 'x' })).resolves.toMatchObject({
      reason: 'unattended',
    });
  });

  it('remembers the first tool that tainted the turn', () => {
    const guard = new MemoryWriteGuard();

    guard.noteToolOutput('memory_read');
    expect(guard.taintedBy).toBeNull();
    guard.noteToolOutput('gmailGetMessage');
    guard.noteToolOutput('fetchWebPage');
    expect(guard.taintedBy).toBe('gmailGetMessage');
  });

  it('asks memory.list whether a name exists when the index left some out', async () => {
    const listMemoryNames = jest.fn().mockResolvedValue(['older-note']);
    const guard = new MemoryWriteGuard({
      taintedBy: 'pasted text',
      memoryIndex: { names: ['newer-note'], complete: false },
      listMemoryNames,
    });

    await expect(guard.check('memory_write', { name: 'older-note' })).resolves.toMatchObject({
      reason: 'overwrite',
    });
    await expect(guard.check('memory_write', { name: 'newer-note' })).resolves.toMatchObject({
      reason: 'overwrite',
    });
    expect(listMemoryNames).toHaveBeenCalledTimes(1);
  });

  it('does not list memories when the index is complete', async () => {
    const listMemoryNames = jest.fn();
    const guard = new MemoryWriteGuard({
      taintedBy: 'documents',
      memoryIndex: { names: [], complete: true },
      listMemoryNames,
    });

    await expect(guard.check('memory_write', { title: 'New Note' })).resolves.toMatchObject({
      reason: 'untrusted_content',
    });
    expect(listMemoryNames).not.toHaveBeenCalled();
  });

  it('still refuses a tainted write when listing memories fails', async () => {
    const guard = new MemoryWriteGuard({
      taintedBy: 'documents',
      listMemoryNames: jest.fn().mockRejectedValue(new Error('down')),
    });

    await expect(guard.check('memory_write', { name: 'x' })).resolves.toMatchObject({
      reason: 'untrusted_content',
    });
  });

  it('counts parallel deletes in one turn', async () => {
    const guard = new MemoryWriteGuard();

    const results = await Promise.all([
      guard.check('memory_delete', { name: 'a' }),
      guard.check('memory_delete', { name: 'b' }),
    ]);

    expect(results.filter((result) => result === null)).toHaveLength(1);
    expect(results.find((result) => result !== null)).toMatchObject({
      reason: 'second_delete',
    });
  });
});

describe('memoryWriteTargetName', () => {
  it('uses the given name, or derives one from the title', () => {
    expect(memoryWriteTargetName({ name: 'prefers-mornings', title: 'Other' })).toBe(
      'prefers-mornings',
    );
    expect(memoryWriteTargetName({ title: 'Prefers Morning Meetings!' })).toBe(
      'prefers-morning-meetings',
    );
    expect(memoryWriteTargetName({})).toBeNull();
  });
});

describe('memoryNamesFromListResult', () => {
  it('reads the names from the structured data or the text content', () => {
    const data = {
      total: 2,
      truncated: false,
      memories: [{ name: 'a' }, { name: 'b' }],
    };

    expect(memoryNamesFromListResult({ data, isError: false })).toEqual(['a', 'b']);
    expect(
      memoryNamesFromListResult({
        content: [{ type: 'text', text: JSON.stringify(data) }],
      }),
    ).toEqual(['a', 'b']);
    expect(memoryNamesFromListResult({ type: 'tool_error' })).toBeNull();
    expect(memoryNamesFromListResult(null)).toBeNull();
  });
});
