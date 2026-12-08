import { buildChatEnvironmentSection, type ChatEnvironmentFacts } from './chat-environment';

const facts = (overrides: Partial<ChatEnvironmentFacts> = {}): ChatEnvironmentFacts => ({
  toolNames: [],
  browser: null,
  vercelConnected: false,
  posthogConnected: false,
  notionConnected: false,
  bookingProviders: [],
  ...overrides,
});

describe('buildChatEnvironmentSection', () => {
  it('lists what is connected and what is not', () => {
    const section = buildChatEnvironmentSection(
      facts({
        toolNames: ['linear_list_issues'],
        posthogConnected: true,
        posthogProjectName: 'Web',
        bookingProviders: ['calendly'],
      }),
    );

    expect(section).toContain(
      '- Connected apps: Linear (issues, projects, comments), PostHog (project "Web"), Calendly.',
    );
    expect(section).toContain('- Not connected, as far as Collabute can tell: Vercel, Notion.');
    expect(section).toContain('shows the user a card to connect it');
  });

  it('leaves out the connected line when nothing is connected', () => {
    const section = buildChatEnvironmentSection(facts());

    expect(section).not.toContain('Connected apps');
    expect(section).toContain(
      '- Not connected, as far as Collabute can tell: Linear, Vercel, PostHog, Notion.',
    );
  });

  it('always says Slack cannot be read or messaged', () => {
    expect(buildChatEnvironmentSection(facts())).toContain(
      'Slack can never be read, searched or messaged from here',
    );
  });

  it('answers a request to read Slack without looking for a tool', () => {
    expect(buildChatEnvironmentSection(facts())).toContain(
      'with no tool call and no search for a Slack tool',
    );
  });

  it('repeats the stop-or-steer rule for the Mac, which keeps corrections steering on this route', () => {
    const section = buildChatEnvironmentSection(
      facts({ mac: { agents: [{ label: 'Claude', signedIn: true }], projects: [] } }),
    );
    expect(section).toContain(
      'While a job runs there: ask whether the user still wants this agent',
    );
  });

  it('offers to read pasted Slack messages only when someone is there to paste them', () => {
    expect(buildChatEnvironmentSection(facts({}))).toContain('messages they paste');
    expect(buildChatEnvironmentSection(facts({ unattended: true }))).not.toContain(
      'messages they paste',
    );
  });

  it('describes the browser the model can drive', () => {
    expect(buildChatEnvironmentSection(facts({ browser: 'chrome' }))).toContain(
      "the user's own Chrome is connected",
    );
    expect(buildChatEnvironmentSection(facts({ browser: 'app' }))).toContain(
      "Collabute's built-in browser is available",
    );
    expect(buildChatEnvironmentSection(facts({ toolNames: ['connectChrome'] }))).toContain(
      'Browser: none connected',
    );
    // No browser and no way to connect one: nothing to say.
    expect(buildChatEnvironmentSection(facts())).not.toContain('Browser:');
  });

  it('does not claim Gmail is connected just because its tools are registered', () => {
    expect(buildChatEnvironmentSection(facts())).toContain('there is no mail integration');

    const withGmailTools = buildChatEnvironmentSection(
      facts({ toolNames: ['gmailSearchMessages'] }),
    );
    expect(withGmailTools).toContain('if the user has connected Gmail');
    expect(withGmailTools).not.toContain('there is no mail integration');
  });

  it('says how mail is reached with the browser this run has', () => {
    expect(buildChatEnvironmentSection(facts({ browser: 'chrome' }))).toContain(
      'Mail is handled on the mail site with the browser tools.',
    );
    expect(buildChatEnvironmentSection(facts({ toolNames: ['connectChrome'] }))).toContain(
      "Mail is handled on the mail site in the user's browser, which connectChrome connects.",
    );
    expect(buildChatEnvironmentSection(facts())).toContain(
      "Mail is handled on the mail site in a browser, which this run can't reach.",
    );
  });

  it('counts Linear as connected when only its write tools are registered', () => {
    expect(
      buildChatEnvironmentSection(facts({ toolNames: ['prepare_linear_create_issue'] })),
    ).toContain('Connected apps: Linear');
  });

  it('leaves GitHub to its tools, which are registered either way', () => {
    expect(buildChatEnvironmentSection(facts({ toolNames: ['githubListRepositories'] }))).toContain(
      '- GitHub: its tools say whether the user has connected it.',
    );
    expect(buildChatEnvironmentSection(facts())).not.toContain('GitHub');
  });

  it('says whether the Mac can take work', () => {
    const online = buildChatEnvironmentSection(
      facts({
        mac: {
          agents: [
            { label: 'Claude', signedIn: true },
            { label: 'Codex', signedIn: false },
          ],
          projects: ['web', 'api'],
        },
      }),
    );
    expect(online).toContain('- Mac: online, with Claude, Codex (not signed in).');
    expect(online).toContain('Projects there: web, api.');

    // Null covers a Mac that is offline and one that is online with nobody signed in.
    const unavailable = buildChatEnvironmentSection(facts({ mac: null }));
    expect(unavailable).toContain("no agent on the user's Mac can take work right now");
    expect(unavailable).not.toContain('not connected');
    // A run that can't use the Mac at all says nothing about it.
    expect(buildChatEnvironmentSection(facts())).not.toContain('Mac:');
  });

  it('lists at most twelve projects', () => {
    const projects = Array.from({ length: 20 }, (_, index) => `project-${index + 1}`);
    const section = buildChatEnvironmentSection(facts({ mac: { agents: [], projects } }));

    expect(section).toContain('project-12.');
    expect(section).not.toContain('project-13');
  });

  it('explains the screen note on a spoken turn, and not on an unattended run', () => {
    expect(buildChatEnvironmentSection(facts({ spoken: true }))).toContain(
      'it says which app was in front of them and what was on screen; the app added it',
    );
    const unattended = buildChatEnvironmentSection(facts({ spoken: true, unattended: true }));
    expect(unattended).not.toContain('speaking to you');
    // How an unattended run behaves is the background-job section's to say.
    expect(unattended).not.toMatch(/nobody is watching|no one to/i);
  });

  it('reports explicit Gmail connection state and Company Brain write restrictions when supplied', () => {
    const connected = buildChatEnvironmentSection(
      facts({
        toolNames: ['gmailSearchMessages'],
        gmailConnected: true,
        canWriteCompanyBrain: false,
      }),
    );
    expect(connected).toContain(
      '- Email: Gmail is connected (read-only: search and read with the gmail tools via search_tools).',
    );
    expect(connected).toContain(
      '- Company brain: read/search only for this user (organization admin permission is required to import, edit, or remove sources).',
    );

    const disconnected = buildChatEnvironmentSection(
      facts({
        toolNames: ['gmailSearchMessages'],
        gmailConnected: false,
      }),
    );
    expect(disconnected).toContain(
      '- Email: Gmail is not connected yet (calling a gmail tool shows the connect card).',
    );
  });
});
