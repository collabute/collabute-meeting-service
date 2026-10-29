import {
  MemoryWriteGuard,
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
  it('lets other tools through untouched', () => {
    const guard = new MemoryWriteGuard({
      taintedBy: 'documents',
      unattended: true,
    });

    expect(guard.check('memory_read', { name: 'x' })).toBeNull();
    expect(guard.check('prepareCreateTask', {})).toBeNull();
  });

  it('refuses every memory change in an unattended run', () => {
    const guard = new MemoryWriteGuard({ unattended: true });

    expect(guard.check('memory_write', { title: 'x' })).toMatchObject({
      reason: 'unattended',
      needsUserConfirmation: false,
    });
    expect(guard.check('memory_delete', { name: 'x' })).toMatchObject({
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

  it('tells an overwrite from a new memory by the memory index alone', () => {
    const guard = new MemoryWriteGuard({
      taintedBy: 'pasted text',
      memoryIndex: { names: ['newer-note'], complete: false },
    });

    expect(guard.check('memory_write', { name: 'newer-note' })).toMatchObject({
      reason: 'overwrite',
    });
    // Not in the index: refused all the same, in the plain wording.
    expect(guard.check('memory_write', { name: 'older-note' })).toMatchObject({
      reason: 'untrusted_content',
    });
  });

  it('lets a turn update the memory it read, but not another one', () => {
    const guard = new MemoryWriteGuard();

    guard.noteToolOutput('memory_read', { name: 'billing-owner' });

    expect(guard.taintedBy).toBeNull();
    expect(guard.check('memory_write', { name: 'billing-owner', title: 'x' })).toBeNull();
    expect(guard.check('memory_write', { title: 'Billing Owner' })).toBeNull();
    const other = guard.check('memory_write', { name: 'invoice-address' });
    expect(other).toMatchObject({ reason: 'after_memory_read', needsUserConfirmation: true });
    expect(other?.message).toContain('"billing-owner"');
    expect(guard.check('memory_write', {})).toMatchObject({ reason: 'after_memory_read' });
  });

  it('refuses every write after a memory_read whose name it could not tell', () => {
    const guard = new MemoryWriteGuard();

    guard.noteToolOutput('memory_read', {});

    expect(guard.check('memory_write', { name: 'anything' })).toMatchObject({
      reason: 'after_memory_read',
    });
  });

  it.each([
    ['memory_read', { name: 'billing-owner' }],
    ['memory_list', {}],
  ])('asks before any delete once the turn saw %s output', (toolName, args) => {
    const guard = new MemoryWriteGuard();

    guard.noteToolOutput(toolName, args);

    expect(guard.check('memory_delete', { name: 'billing-owner' })).toMatchObject({
      reason: 'after_memory_read',
      needsUserConfirmation: true,
    });
    expect(guard.check('memory_delete', { name: 'other' })).toMatchObject({
      reason: 'after_memory_read',
    });
  });

  it('still lets a turn that only listed memories save a new one', () => {
    const guard = new MemoryWriteGuard();

    guard.noteToolOutput('memory_list', {});

    expect(guard.check('memory_write', { title: 'Prefers mornings' })).toBeNull();
  });

  it('counts deletes in one turn', () => {
    const guard = new MemoryWriteGuard();

    const results = [
      guard.check('memory_delete', { name: 'a' }),
      guard.check('memory_delete', { name: 'b' }),
    ];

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
