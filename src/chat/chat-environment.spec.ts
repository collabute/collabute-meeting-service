import { buildChatEnvironmentSection, type ChatEnvironmentFacts } from './chat-environment';

const facts = (overrides: Partial<ChatEnvironmentFacts> = {}): ChatEnvironmentFacts => ({
  toolNames: [],
  browser: null,
  slackConnected: false,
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
        slackConnected: true,
        posthogConnected: true,
        posthogProjectName: 'Web',
        bookingProviders: ['calendly'],
      }),
    );

    expect(section).toContain(
      '- Connected apps: Linear (issues, projects, comments), Slack (send a message only), PostHog (project "Web"), Calendly.',
    );
    expect(section).toContain('- Not connected: Vercel, Notion.');
  });

  it('leaves out the connected line when nothing is connected', () => {
    const section = buildChatEnvironmentSection(facts());

    expect(section).not.toContain('Connected apps');
    expect(section).toContain('- Not connected: Linear, Slack, Vercel, PostHog, Notion.');
  });

  it('always says Slack cannot be read', () => {
    for (const slackConnected of [true, false]) {
      expect(buildChatEnvironmentSection(facts({ slackConnected }))).toContain(
        'Slack can never be read or searched from here',
      );
    }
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

  it('sends mail through the browser unless Gmail tools are registered', () => {
    expect(buildChatEnvironmentSection(facts())).toContain('there is no mail integration');
    expect(buildChatEnvironmentSection(facts({ toolNames: ['gmailSearchMessages'] }))).toContain(
      'Gmail can be searched and read',
    );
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

    expect(buildChatEnvironmentSection(facts({ mac: null }))).toContain(
      "the user's Mac app is not connected",
    );
    // A run that can't use the Mac at all says nothing about it.
    expect(buildChatEnvironmentSection(facts())).not.toContain('Mac:');
  });

  it('lists at most twelve projects', () => {
    const projects = Array.from({ length: 20 }, (_, index) => `project-${index + 1}`);
    const section = buildChatEnvironmentSection(facts({ mac: { agents: [], projects } }));

    expect(section).toContain('project-12.');
    expect(section).not.toContain('project-13');
  });

  it('tells a spoken turn where the front app is named, and an unattended run that nobody is there', () => {
    expect(buildChatEnvironmentSection(facts({ spoken: true }))).toContain(
      'The app in front of them is named at the end of their message',
    );
    const unattended = buildChatEnvironmentSection(facts({ spoken: true, unattended: true }));
    expect(unattended).toContain('Nobody is watching this run');
    expect(unattended).not.toContain('talking to you');
  });
});
