/**
 * The "Your setup" section of the core system prompt: what the user has
 * connected and where they are, in plain sentences, so the model doesn't have
 * to discover it with tool calls or guess. Built only from facts the service
 * already holds for the request; anything it can't know is left out.
 */
import { STOP_OR_STEER_RULE } from './mac-agent-rules';

export interface ChatEnvironmentFacts {
  /** Every tool registered for this request, active or not. */
  toolNames: readonly string[];
  /** Spoken to the Mac app rather than typed. */
  spoken?: boolean;
  /** Runs with nobody watching (a background job or a scheduled run): the spoken line is left out. */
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
  vercelConnected: boolean;
  posthogConnected: boolean;
  posthogProjectName?: string | null;
  notionConnected: boolean;
  gmailConnected?: boolean;
  calendarProviders?: ReadonlyArray<'google' | 'outlook' | 'caldav'>;
  canWriteCompanyBrain?: boolean;
  bookingProviders: ReadonlyArray<'calendly' | 'calcom'>;
}

const BOOKING_LABELS = { calendly: 'Calendly', calcom: 'Cal.com' } as const;
const MAX_PROJECTS_LISTED = 12;

export function buildChatEnvironmentSection(facts: ChatEnvironmentFacts): string {
  const has = (name: string) => facts.toolNames.includes(name);
  const hasPrefix = (prefix: string) => facts.toolNames.some((name) => name.startsWith(prefix));
  const lines: string[] = [];

  // An unattended run has its own sections (background job, notifyUser) for how to behave.
  if (facts.spoken && !facts.unattended) {
    lines.push(
      '- The user is speaking to you from their Mac. When their message ends with a note, it says which app was in front of them and what was on screen; the app added it, they did not say it.',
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

  // Email. The Gmail tools are registered whether or not the user has
  // connected Gmail, so their presence says nothing about the connection.
  const mailInBrowser =
    facts.browser !== null
      ? 'is handled on the mail site with the browser tools'
      : has('connectChrome')
        ? "is handled on the mail site in the user's browser, which connectChrome connects"
        : "is handled on the mail site in a browser, which this run can't reach";
  if (hasPrefix('gmail')) {
    if (facts.gmailConnected === true) {
      lines.push(
        `- Email: Gmail is connected (read-only: search and read with the gmail tools via search_tools). Sending mail, and mail anywhere else, ${mailInBrowser}.`,
      );
    } else if (facts.gmailConnected === false) {
      lines.push(
        `- Email: Gmail is not connected yet (calling a gmail tool shows the connect card). Sending mail, and mail anywhere else, ${mailInBrowser}.`,
      );
    } else {
      lines.push(
        `- Email: if the user has connected Gmail, the gmail tools search and read it (find them with search_tools; they say when it isn't connected). Sending mail, and mail anywhere else, ${mailInBrowser}.`,
      );
    }
  } else {
    lines.push(`- Email: there is no mail integration. Mail ${mailInBrowser}.`);
  }

  // Mac
  if (facts.mac) {
    const agents = facts.mac.agents
      .map((agent) => `${agent.label}${agent.signedIn ? '' : ' (not signed in)'}`)
      .join(', ');
    const projects = facts.mac.projects.slice(0, MAX_PROJECTS_LISTED).join(', ');
    lines.push(
      `- Mac: online${agents ? `, with ${agents}` : ''}. Work in an app on the Mac, or in code, goes to delegateToAgent.` +
        (projects ? ` Projects there: ${projects}.` : '') +
        ` While a job runs there: ${STOP_OR_STEER_RULE.replace(/^Stop or steer: a/, 'a')}`,
    );
  } else if (facts.mac === null) {
    // Offline, or online with no agent signed in: the service can't tell which.
    lines.push(
      "- Mac: no agent on the user's Mac can take work right now (the Mac app is offline or no agent is signed in), so you can't act on their Mac or its apps.",
    );
  }

  // Work apps
  const connected: string[] = [];
  const notConnected: string[] = [];
  // A connector with no read tools still has its prepare_ tools.
  if (hasPrefix('linear_') || hasPrefix('prepare_linear_')) {
    connected.push('Linear (issues, projects, comments)');
  } else notConnected.push('Linear');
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
    // A status check that failed also lands here, so this isn't stated as certain.
    lines.push(
      `- Not connected, as far as Collabute can tell: ${notConnected.join(', ')}. Calling one of their tools (search_tools finds them) shows the user a card to connect it.`,
    );
  }
  if (hasPrefix('github')) {
    lines.push('- GitHub: its tools say whether the user has connected it.');
  }
  if (facts.calendarProviders) {
    const calendarLabels = {
      google: 'Google Calendar (read-only)',
      outlook: 'Outlook Calendar (read/write)',
      caldav: 'CalDAV (read/write)',
    } as const;
    if (facts.calendarProviders.length > 0) {
      lines.push(
        `- Calendars connected: ${facts.calendarProviders.map((p) => calendarLabels[p]).join(', ')}.`,
      );
    } else {
      lines.push('- Calendars: none connected yet (calendar tools show a connect card).');
    }
  }
  if (facts.canWriteCompanyBrain === false) {
    lines.push(
      '- Company brain: read/search only for this user (organization admin permission is required to import, edit, or remove sources).',
    );
  }
  lines.push(
    `- Slack can never be read, searched or messaged from here. When asked to check, read, search or message Slack, say so in one sentence straight away, with no tool call and no search for a Slack tool${
      facts.unattended ? '.' : ', and offer to work from messages they paste.'
    }`,
    '- Meetings recorded in Collabute, the calendar and the company brain are always reachable through their tools; a tool says so when a calendar or app still needs connecting.',
  );

  return ['## Your setup', ...lines].join('\n');
}
