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

/** What the gateway's memory.read returns for a memory it found. */
const found = (name: string) => ({
  result: { isError: false, data: { memory: { name, body: 'Saved text' } } },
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

  it('lets a turn update the memory it read, by name, but not another one', () => {
    const guard = new MemoryWriteGuard();

    guard.noteToolOutput('memory_read', { name: 'billing-owner' }, found('billing-owner'));

    expect(guard.taintedBy).toBeNull();
    expect(guard.check('memory_write', { name: 'billing-owner', title: 'x' })).toBeNull();
    const other = guard.check('memory_write', { name: 'invoice-address' });
    expect(other).toMatchObject({ reason: 'after_memory_read', needsUserConfirmation: true });
    expect(other?.message).toContain('"billing-owner"');
    expect(guard.check('memory_write', {})).toMatchObject({ reason: 'after_memory_read' });
  });

  it('refuses a title-only write after a read, even when the title gives the read name', () => {
    const guard = new MemoryWriteGuard();

    guard.noteToolOutput('memory_read', { name: 'billing-owner' }, found('billing-owner'));

    expect(guard.check('memory_write', { title: 'Billing Owner' })).toMatchObject({
      reason: 'after_memory_read',
    });
  });

  it('refuses every write once a turn has read more than one memory', () => {
    const guard = new MemoryWriteGuard();

    // A memory that was read could steer a change to the next one.
    guard.noteToolOutput('memory_read', { name: 'billing-owner' }, found('billing-owner'));
    guard.noteToolOutput('memory_read', { name: 'invoice-address' }, found('invoice-address'));

    for (const name of ['billing-owner', 'invoice-address']) {
      expect(guard.check('memory_write', { name })).toMatchObject({
        reason: 'after_memory_read',
      });
    }
    // Reading the same memory twice is still one memory.
    const again = new MemoryWriteGuard();
    again.noteToolOutput('memory_read', { name: 'billing-owner' }, found('billing-owner'));
    again.noteToolOutput('memory_read', { name: 'billing-owner' }, found('billing-owner'));
    expect(again.check('memory_write', { name: 'billing-owner' })).toBeNull();
  });

  it.each([
    ['an MCP error', { result: { isError: true, data: { code: 'MCP_NOT_FOUND' } } }],
    ['a tool error', { result: { type: 'tool_error', message: 'Gateway down' } }],
    ['a thrown error', { failed: true as const }],
  ])('records no memory for a read that failed with %s', (_label, outcome) => {
    const guard = new MemoryWriteGuard();

    guard.noteToolOutput('memory_read', { name: 'billing-owner' }, outcome);
    // It showed the model no saved memory: the turn is as if it never read.
    expect(guard.check('memory_write', { name: 'prefers-mornings' })).toBeNull();
    expect(guard.check('memory_delete', { name: 'prefers-mornings' })).toBeNull();

    // A failed read next to a successful one doesn't count as a read memory.
    guard.noteToolOutput('memory_read', { name: 'invoice-address' }, found('invoice-address'));
    expect(guard.check('memory_write', { name: 'billing-owner' })).toMatchObject({
      reason: 'after_memory_read',
    });
    expect(guard.check('memory_write', { name: 'invoice-address' })).toBeNull();
  });

  it.each([
    ['no name', {}, found('anything')],
    ['an unrecognized result', { name: 'anything' }, { result: { text: 'something' } }],
    ['no outcome', { name: 'anything' }, undefined],
  ])('refuses every write after a memory_read with %s', (_label, args, outcome) => {
    const guard = new MemoryWriteGuard();

    guard.noteToolOutput('memory_read', args, outcome);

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

  it('points the user elsewhere when every follow-up carries the outside content', () => {
    const guard = new MemoryWriteGuard({
      taintedBy: 'channel history',
      taintPersists: true,
      memoryIndex: { names: ['billing-owner'], complete: true },
    });

    for (const [toolName, args] of [
      ['memory_write', { title: 'Prefers mornings' }],
      ['memory_write', { name: 'billing-owner' }],
      ['memory_delete', { name: 'billing-owner' }],
    ] as const) {
      const message = guard.check(toolName, args)?.message ?? '';
      expect(message).toContain('channel history');
      expect(message).toContain('in the Collabute app or in a new direct message to Flow');
      expect(message).not.toContain('confirm in their next message');
    }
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
