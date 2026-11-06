import { FlowSurfaceSchema } from './surface.schema';

/** The desktop's letter.json fixture (collabute-desktop, feat/notch-surfaces). */
const letterFixture = () => ({
  v: 1,
  id: 'srf_letter',
  revision: 1,
  template: 'letter',
  size: 'card',
  state: 'waiting',
  accent: 'auto',
  data: {
    to: [{ name: 'Ali Rezaei', address: 'ali@northwind.co' }],
    subject: 'Deck for Friday',
    body: 'Hi Ali,\n\nThe deck is in the shared folder.\n\nSee you then,\nSam',
  },
  actions: [
    {
      id: 'cancel',
      label: 'Cancel',
      style: 'secondary',
      kind: 'cancel',
      pendingId: 'pa_demo',
    },
    { id: 'confirm', label: 'Send', style: 'primary', kind: 'confirm', pendingId: 'pa_demo' },
  ],
  source: { label: 'Gmail · sam@collabute.ai' },
  fallback: { title: 'Send to Ali?', detail: 'Deck for Friday' },
});

type Fixture = ReturnType<typeof letterFixture> & Record<string, unknown>;

const withChange = (change: (surface: Fixture) => void): unknown => {
  const surface = letterFixture() as Fixture;
  change(surface);
  return surface;
};

describe('FlowSurfaceSchema', () => {
  it('accepts the desktop letter fixture', () => {
    expect(FlowSurfaceSchema.safeParse(letterFixture()).success).toBe(true);
  });

  it('accepts expiresAt, done, cc, bcc and every action kind', () => {
    const surface = withChange((s) => {
      s.expiresAt = '2026-11-05T08:05:00.000Z';
      s.done = { title: 'Sent to Ali', detail: 'Deck for Friday' };
      Object.assign(s.data, { cc: [{ address: 'finance@northwind.co' }], bcc: [] });
      s.actions = [
        { id: 'a', label: 'Approve', kind: 'approveJob', jobId: 'job_1' },
        { id: 'b', label: 'Open', kind: 'openUrl', url: 'https://northwind.co/deck' },
        { id: 'c', label: 'Again', kind: 'say', text: 'Prepare that email again' },
        { id: 'd', label: 'Close', kind: 'dismiss' },
      ] as never;
    });
    expect(FlowSurfaceSchema.safeParse(surface).success).toBe(true);
  });

  it.each([
    ['at the top level', (s: Fixture) => (s.color = '#ff0000')],
    ['in data', (s: Fixture) => Object.assign(s.data, { html: '<b>hi</b>' })],
    ['in a recipient', (s: Fixture) => Object.assign(s.data.to[0], { font: 'Comic Sans' })],
    ['in an action', (s: Fixture) => Object.assign(s.actions[0], { size: 'huge' })],
    ['in the fallback', (s: Fixture) => Object.assign(s.fallback, { markdown: '**x**' })],
    ['in the source', (s: Fixture) => Object.assign(s.source, { icon: 'x' })],
  ])('rejects an extra key %s', (_where, change) => {
    expect(FlowSurfaceSchema.safeParse(withChange(change)).success).toBe(false);
  });

  it.each(['javascript:alert(1)', 'data:text/html,<script>1</script>', 'file:///etc/passwd'])(
    'rejects an openUrl of %s',
    (url) => {
      const surface = withChange((s) => {
        s.actions = [{ id: 'open', label: 'Open', kind: 'openUrl', url }] as never;
      });
      expect(FlowSurfaceSchema.safeParse(surface).success).toBe(false);
    },
  );

  it('rejects a source url that is not http(s)', () => {
    const surface = withChange((s) => Object.assign(s.source, { url: 'javascript:alert(1)' }));
    expect(FlowSurfaceSchema.safeParse(surface).success).toBe(false);
  });

  it('rejects a missing fallback', () => {
    const surface = withChange((s) => delete (s as Partial<Fixture>).fallback);
    expect(FlowSurfaceSchema.safeParse(surface).success).toBe(false);
  });

  it('rejects more than four actions, and duplicate action ids', () => {
    const tooMany = withChange((s) => {
      s.actions = Array.from({ length: 5 }, (_, i) => ({
        id: `x${i}`,
        label: 'X',
        kind: 'dismiss',
      })) as never;
    });
    const duplicate = withChange((s) => {
      s.actions[1].id = 'cancel';
    });
    expect(FlowSurfaceSchema.safeParse(tooMany).success).toBe(false);
    expect(FlowSurfaceSchema.safeParse(duplicate).success).toBe(false);
  });

  it.each(['dismiss', 'flow'])('rejects the reserved action id %s on any kind', (id) => {
    for (const action of [
      { id, label: 'Close', kind: 'dismiss' },
      { id, label: 'Send', kind: 'confirm', pendingId: 'pa_demo' },
      { id, label: 'Open', kind: 'openUrl', url: 'https://northwind.co' },
    ]) {
      const surface = withChange((s) => {
        s.actions = [action] as never;
      });
      expect(FlowSurfaceSchema.safeParse(surface).success).toBe(false);
    }
  });

  it.each(['a:b', ':confirm', 'confirm:'])('rejects an action id with a colon (%s)', (id) => {
    for (const action of [
      { id, label: 'Close', kind: 'dismiss' },
      { id, label: 'Send', kind: 'confirm', pendingId: 'pa_demo' },
    ]) {
      const surface = withChange((s) => {
        s.actions = [action] as never;
      });
      expect(FlowSurfaceSchema.safeParse(surface).success).toBe(false);
    }
  });

  it('allows the dismiss kind under any other id', () => {
    const surface = withChange((s) => {
      s.actions = [{ id: 'close', label: 'Close', kind: 'dismiss' }] as never;
    });
    expect(FlowSurfaceSchema.safeParse(surface).success).toBe(true);
  });

  it('rejects an unknown action kind, template, or a letter with no recipient', () => {
    const kind = withChange((s) => Object.assign(s.actions[0], { kind: 'runScript' }));
    const template = withChange((s) => (s.template = 'webview'));
    const noRecipient = withChange((s) => (s.data.to = []));
    for (const surface of [kind, template, noRecipient]) {
      expect(FlowSurfaceSchema.safeParse(surface).success).toBe(false);
    }
  });

  it('accepts an empty subject or body, and a letter only to Cc or Bcc', () => {
    const empty = withChange((s) => Object.assign(s.data, { subject: '', body: '' }));
    const ccOnly = withChange((s) =>
      Object.assign(s.data, { to: [], cc: [{ address: 'c@x.co' }] }),
    );
    const bccOnly = withChange((s) =>
      Object.assign(s.data, { to: [], cc: [], bcc: [{ address: 'b@x.co' }] }),
    );
    for (const surface of [empty, ccOnly, bccOnly]) {
      expect(FlowSurfaceSchema.safeParse(surface).success).toBe(true);
    }
  });

  it('rejects a letter with no recipient in to, cc or bcc, or no to list at all', () => {
    const none = withChange((s) => Object.assign(s.data, { to: [], cc: [], bcc: [] }));
    const noTo = withChange((s) => {
      delete (s.data as { to?: unknown }).to;
      Object.assign(s.data, { cc: [{ address: 'c@x.co' }] });
    });
    const tooLong = withChange((s) => (s.data.subject = 'x'.repeat(1_001)));
    for (const surface of [none, noTo, tooLong]) {
      expect(FlowSurfaceSchema.safeParse(surface).success).toBe(false);
    }
  });

  it('rejects a revision that is not a positive integer', () => {
    for (const revision of [0, -1, 1.5]) {
      const surface = withChange((s) => (s.revision = revision));
      expect(FlowSurfaceSchema.safeParse(surface).success).toBe(false);
    }
  });
});
