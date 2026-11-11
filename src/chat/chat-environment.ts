/**
 * The "Your setup" section of the core system prompt: what the user has
 * connected and where they are, in plain sentences, so the model doesn't have
 * to discover it with tool calls or guess. Built only from facts the service
 * already holds for the request; anything it can't know is left out.
 */
export interface ChatEnvironmentFacts {
  /** Every tool registered for this request, active or not. */
  toolNames: readonly string[];
  /** Spoken to the Mac app rather than typed. */
  spoken?: boolean;
  /** Runs with nobody watching (a background job or a scheduled run). */
  unattended?: boolean;
  /**
   * The browser the model can drive: the user's own Chrome, the app's
   * built-in browser, or none.
   */
  browser: 'chrome' | 'app' | null;
  /**
   * The user's Mac app: its agents and projects when online, null when
   * offline, undefined when this run can't hand work to it at all.
   */
  mac?: {
    agents: ReadonlyArray<{ label: string; signedIn: boolean }>;
    projects: readonly string[];
  } | null;
  slackConnected: boolean;
  vercelConnected: boolean;
  posthogConnected: boolean;
  posthogProjectName?: string | null;
  notionConnected: boolean;
  bookingProviders: ReadonlyArray<'calendly' | 'calcom'>;
}

const BOOKING_LABELS = { calendly: 'Calendly', calcom: 'Cal.com' } as const;
const MAX_PROJECTS_LISTED = 12;

export function buildChatEnvironmentSection(facts: ChatEnvironmentFacts): string {
  const has = (name: string) => facts.toolNames.includes(name);
  const hasPrefix = (prefix: string) => facts.toolNames.some((name) => name.startsWith(prefix));
  const lines: string[] = [];

  if (facts.unattended) {
    lines.push('- Nobody is watching this run: there is no one to answer a question or confirm.');
  } else if (facts.spoken) {
    lines.push(
      '- The user is talking to you through the Collabute app on their Mac. The app in front of them is named at the end of their message.',
    );
  }

  // Browser
  if (facts.browser === 'chrome') {
    lines.push(
      "- Browser: the user's own Chrome is connected. With the browser tools you can read and act on sites they are signed in to.",
    );
  } else if (facts.browser === 'app') {
    lines.push(
      "- Browser: Collabute's built-in browser is available, signed in wherever the user has logged in there. Their own Chrome is not connected.",
    );
  } else if (has('connectChrome')) {
    lines.push(
      "- Browser: none connected, so you can't read or act on websites yet. connectChrome shows the card that connects the user's Chrome; call it directly when a request needs a site.",
    );
  }

  // Email
  if (hasPrefix('gmail')) {
    lines.push(
      '- Email: Gmail can be searched and read with the gmail tools (find them with search_tools). Sending mail happens in the browser.',
    );
  } else {
    lines.push(
      "- Email: there is no mail integration. Mail is read and sent on the mail site in the user's browser, so it needs the browser above.",
    );
  }

  // Mac
  if (facts.mac) {
    const agents = facts.mac.agents
      .map((agent) => `${agent.label}${agent.signedIn ? '' : ' (not signed in)'}`)
      .join(', ');
    const projects = facts.mac.projects.slice(0, MAX_PROJECTS_LISTED).join(', ');
    lines.push(
      `- Mac: online${agents ? `, with ${agents}` : ''}. Work in an app on the Mac, or in code, goes to delegateToAgent.` +
        (projects ? ` Projects there: ${projects}.` : ''),
    );
  } else if (facts.mac === null) {
    lines.push(
      "- Mac: the user's Mac app is not connected, so you can't act on their Mac or its apps.",
    );
  }

  // Work apps
  const connected: string[] = [];
  const notConnected: string[] = [];
  if (hasPrefix('linear_')) connected.push('Linear (issues, projects, comments)');
  else notConnected.push('Linear');
  if (facts.slackConnected) connected.push('Slack (send a message only)');
  else notConnected.push('Slack');
  if (facts.vercelConnected) connected.push('Vercel');
  else notConnected.push('Vercel');
  if (facts.posthogConnected) {
    connected.push(
      facts.posthogProjectName ? `PostHog (project "${facts.posthogProjectName}")` : 'PostHog',
    );
  } else notConnected.push('PostHog');
  if (facts.notionConnected) connected.push('Notion');
  else notConnected.push('Notion');
  for (const provider of facts.bookingProviders) connected.push(BOOKING_LABELS[provider]);

  if (connected.length > 0) lines.push(`- Connected apps: ${connected.join(', ')}.`);
  if (notConnected.length > 0) {
    lines.push(`- Not connected: ${notConnected.join(', ')}.`);
  }
  lines.push(
    '- Slack can never be read or searched from here, connected or not: only a message can be sent.',
    '- Meetings recorded in Collabute, the calendar and the company brain are always reachable through their tools; a tool says so when a calendar or app still needs connecting.',
  );

  return ['## Your setup', ...lines].join('\n');
}
