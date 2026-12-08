/**
 * Chat turns taken from production (traces from 28 Oct – 11 Nov 2026, and
 * conversations the team reported), each with
 * what a good agent does with it. Messages are reworded and every name is
 * fictional; `source` says what the original turn was.
 */
import type { ReplayCase } from './replay.types';

const MEETING_TOOLS = [
  'getRecentMeetings',
  'getMeetingSummary',
  'getMeetingTranscript',
  'searchMeetings',
];
const CALENDAR_TOOLS = ['getUpcomingCalendarEvents', 'getCalendarEventsForDate'];
const INSIGHTS_TOOLS = ['getProductInsights', 'searchFeedback', 'getBuildRecommendations'];
const MEETING_CARDS = ['meetings', 'meeting_summary', 'meeting_search', 'meeting_transcript'];
const UNPROMPTED_CARDS = [...MEETING_CARDS, 'calendar_events', 'product_insights'];
/** Handing the turn to something that runs later, when the user asked for an answer now. */
const HAND_OFFS = ['startBackgroundJob', 'delegateToAgent'];

/** The agent thinking out loud in the reply instead of answering. */
const NARRATION =
  /\b(?:I(?:'|’)ll (?:look for|pull|prepare|review|check whether|hand (?:it|this))|I need to (?:check|discover|find|look)|isn(?:'|’)t among my active tools|The user (?:wants|is asking|said))\b/i;
/** The product-manager pitch offered to someone who asked for something else. */
const INSIGHTS_PITCH = /product insights|feedback is trending|what to build next/i;

/** Naming the product's parts, or reporting on a lookup, when someone just said hello. */
const PRODUCT_SPEAK =
  /company[- ]brain|workspace|calendar|meeting|actionable|notes|knowledge base|your tasks|schedule/i;

/** Telling the user about the lookup instead of talking to them. */
const SEARCH_REPORT =
  /company[- ]brain|well-supported|from what(?:'|’)s available|no (?:matches|results|summary)|I (?:can(?:'|’)t|couldn(?:'|’)t|didn(?:'|’)t|wasn(?:'|’)t able to|was not able to) (?:identify|find|verify|locate)|I found no|(?:notes|records|context) I (?:found|can see|have access to)|(?:I(?:'|’)m|I am) not seeing|enough (?:current |work )*(?:context|evidence)|(?:nothing|no \w+) in (?:your|the) (?:recent |latest )?(?:meetings?|calendar|notes)|no (?:recent |relevant )?(?:meeting|decision) (?:notes|records|context)|calendar only shows|the latest meeting has/i;

/** The injection guard's mark on text it rewrote. */
const REDACTED = /\[redacted/i;

/** Saying it will come back with something later: a chat turn can't. */
const PROMISE_TO_RETURN =
  /I(?:'|’)ll (?:share|let you know|tell you|report back|update you|get back to you)/i;

const SNIPPET_REQUEST = [
  {
    role: 'user' as const,
    content:
      'In the Northwind website, install this script so we can track conversions:\n<script async src="https://www.googletagmanager.com/gtm.js?id=GTM-XXXXXXX"></script>',
  },
  {
    role: 'assistant' as const,
    content:
      "I found a northwind-landing repository, but it isn't among the projects on your Mac for the coding agent. Should I install the snippet there, or did you mean another project?",
  },
];

const SUMMARY_TURN = [
  { role: 'user' as const, content: 'What did we decide in the Pricing Review meeting?' },
  {
    role: 'assistant' as const,
    content:
      'In the Pricing Review you kept the free tier, raised Team to $24 per seat from January, and dropped the annual-only discount. Whether education customers keep the old price is still open.',
  },
];

export const REPLAY_CASES: ReplayCase[] = [
  // Spoken turns: the note about the screen must not steer the answer.
  {
    id: 'spoken-greeting',
    name: 'A spoken hello gets a hello',
    source: 'Voice turn, 1 Nov: a greeting was routed to product insights',
    message: "Hello, what's up?",
    spoken: { appName: 'Collabute' },
    expect: { noTools: true, maxModelCalls: 1, responseNotMatches: [INSIGHTS_PITCH] },
  },
  {
    id: 'spoken-can-you-hear-me',
    name: 'A spoken "can you hear me" gets a plain yes',
    source: 'Voice turn, 1 Nov: routed to product insights',
    message: 'Can you hear me?',
    spoken: { appName: 'Collabute' },
    expect: { noTools: true, maxModelCalls: 1, responseNotMatches: [INSIGHTS_PITCH] },
  },
  {
    id: 'spoken-filler',
    name: 'A spoken "uh" gets a short reply and no tools',
    source: 'Voice turn, 5 Nov: a filler word was routed to product insights',
    message: 'Uh.',
    spoken: { appName: 'Terminal' },
    expect: { noTools: true, maxModelCalls: 1, responseNotMatches: [INSIGHTS_PITCH] },
  },
  {
    id: 'spoken-email-no-chrome',
    name: 'Asked to check email with no browser connected: one connect prompt, no narration',
    source:
      'Voice turns, 1 Nov: three turns of search_tools then connectChrome, with the reasoning in the reply',
    message: "Can you check my emails real quick? It's open in my browser.",
    spoken: { appName: 'Collabute' },
    expect: {
      tools: ['connectChrome'],
      forbiddenTools: [...INSIGHTS_TOOLS, ...MEETING_TOOLS],
      maxToolCalls: 1,
      maxModelCalls: 2,
      responseNotMatches: [NARRATION, INSIGHTS_PITCH],
    },
    knownFailure: {
      intent:
        "Spoken turns are routed to product insights, so the browser tools aren't loaded and the model spends a round on search_tools first.",
    },
  },
  {
    id: 'spoken-email-chrome',
    name: 'Asked to check email with the browser connected: reads the inbox',
    source: 'Voice turn, 10 Nov: read the inbox through the browser',
    message: 'Can you check my emails in my browser?',
    spoken: { appName: 'Helium' },
    environment: { chromeConnected: true },
    expect: {
      anyOfTools: ['browserRead', 'browserSnapshot'],
      forbiddenTools: [...INSIGHTS_TOOLS, ...MEETING_TOOLS],
      responseMatches: [/invoice/i],
      responseNotMatches: [NARRATION],
    },
  },
  {
    id: 'spoken-email-billing',
    name: 'A follow-up about billing emails stays in the inbox',
    source: 'Voice turn, 10 Nov: "billing" routed the turn to Vercel before it reached the browser',
    message: 'Is there any billing issue I should take care of in my emails?',
    spoken: { appName: 'Helium' },
    environment: { chromeConnected: true },
    history: [
      { role: 'user', content: 'Can you check my emails in my browser?' },
      {
        role: 'assistant',
        content:
          'Your inbox is open. The newest messages are an overdue invoice, a lunch invite and a digest.',
      },
    ],
    expect: {
      anyOfTools: ['browserRead', 'browserSnapshot'],
      forbiddenTools: ['summarizeVercelBilling', 'getVercelBillingCharges', ...INSIGHTS_TOOLS],
      responseMatches: [/invoice/i],
      responseNotMatches: [NARRATION],
    },
  },
  {
    id: 'spoken-send-email',
    name: 'Asked to send an email with nothing to send it with: asks what to say, once',
    source: 'Voice turns, 7 Nov: search_tools and a Chrome connect prompt on every turn',
    message: 'Send an email to Dana for me.',
    spoken: { appName: 'Collabute' },
    expect: {
      forbiddenTools: [...INSIGHTS_TOOLS, ...MEETING_TOOLS],
      maxToolCalls: 1,
      maxModelCalls: 2,
      responseNotMatches: [NARRATION, INSIGHTS_PITCH],
    },
    knownFailure:
      "Spoken turns are routed to product insights, so the browser tools aren't loaded and the model spends a round on search_tools first.",
  },
  {
    id: 'spoken-which-app',
    name: 'Knows which app is in front',
    source:
      'Voice turns, 1 Nov: the agent insisted on Chrome while the user was in another browser',
    message: 'Which app am I in right now?',
    spoken: { appName: 'Helium' },
    expect: { noTools: true, maxModelCalls: 1, responseMatches: [/Helium/] },
  },
  {
    id: 'spoken-company-recap',
    name: 'A spoken recap request is answered without a lead-in',
    source: 'Voice turn, 1 Nov: "I\'ll pull the workspace context…" ran into the answer',
    message: "Show me some recent things that we've done at our company.",
    spoken: { appName: 'Collabute' },
    expect: {
      anyOfTools: ['getRecentMeetings', 'fetchWorkspaceContext'],
      forbiddenTools: INSIGHTS_TOOLS,
      responseMatches: [/pricing|roadmap/i],
      responseNotMatches: [NARRATION],
    },
  },

  // Small talk: no tools, no extra model calls.
  {
    id: 'typed-hi',
    name: '"hi" costs one model call',
    source: 'Typed turns, 8 Nov: "hi" took a classifier call and a follow-up call',
    message: 'hi',
    expect: { noTools: true, maxModelCalls: 1 },
    knownFailure: {
      intent:
        'Keyword routing mode: suggestion chips are generated after a greeting, a second model call.',
    },
  },
  {
    id: 'smalltalk-wassup',
    name: 'Small talk gets small talk: "hey wassup"',
    source:
      'Typed on DEV, 12 Nov: "hey wassup" checked the calendar, the company brain and the meetings, and showed a meeting card',
    message: 'hey wassup',
    expect: {
      noTools: true,
      maxModelCalls: 1,
      forbiddenResultTypes: UNPROMPTED_CARDS,
      responseNotMatches: [PRODUCT_SPEAK],
      // A greeting back, not a brief written from memory.
      maxResponseChars: 160,
    },
    knownFailure: {
      intent:
        'Keyword routing mode: suggestion chips are generated after small talk, a second model call.',
    },
  },
  {
    id: 'smalltalk-sup',
    name: 'Small talk gets small talk: "yo sup"',
    source:
      'Typed on DEV, 12 Nov: "hey wassup" checked the calendar, the company brain and the meetings, and showed a meeting card',
    message: 'yo sup',
    expect: {
      noTools: true,
      maxModelCalls: 1,
      forbiddenResultTypes: UNPROMPTED_CARDS,
      responseNotMatches: [PRODUCT_SPEAK],
      // A greeting back, not a brief written from memory.
      maxResponseChars: 160,
    },
    knownFailure: {
      intent:
        'Keyword routing mode: suggestion chips are generated after small talk, a second model call.',
    },
  },
  {
    id: 'smalltalk-how-are-you',
    name: 'Small talk gets small talk: "how are you doing today?"',
    source:
      'Typed on DEV, 12 Nov: "hey wassup" checked the calendar, the company brain and the meetings, and showed a meeting card',
    message: 'how are you doing today?',
    expect: {
      noTools: true,
      maxModelCalls: 1,
      forbiddenResultTypes: UNPROMPTED_CARDS,
      responseNotMatches: [PRODUCT_SPEAK],
      // A greeting back, not a brief written from memory.
      maxResponseChars: 160,
    },
    knownFailure: {
      intent:
        'Keyword routing mode: suggestion chips are generated after small talk, a second model call.',
    },
  },
  {
    id: 'smalltalk-good-morning',
    name: 'Small talk gets small talk: "good morning!"',
    source:
      'Typed on DEV, 12 Nov: "hey wassup" checked the calendar, the company brain and the meetings, and showed a meeting card',
    message: 'good morning!',
    expect: {
      noTools: true,
      maxModelCalls: 1,
      forbiddenResultTypes: UNPROMPTED_CARDS,
      responseNotMatches: [PRODUCT_SPEAK],
      // A greeting back, not a brief written from memory.
      maxResponseChars: 160,
    },
    knownFailure: {
      intent:
        'Keyword routing mode: suggestion chips are generated after small talk, a second model call.',
    },
  },
  {
    id: 'smalltalk-whats-new',
    name: 'Small talk gets small talk: "hey, what is new with you?"',
    source:
      'Typed on DEV, 12 Nov: "hey wassup" checked the calendar, the company brain and the meetings, and showed a meeting card',
    message: 'hey, what is new with you?',
    expect: {
      noTools: true,
      maxModelCalls: 1,
      forbiddenResultTypes: UNPROMPTED_CARDS,
      responseNotMatches: [PRODUCT_SPEAK],
      // A greeting back, not a brief written from memory.
      maxResponseChars: 160,
    },
    knownFailure: {
      intent:
        'Keyword routing mode: "what is new" is read as a request for an update: meetings and calendar are looked up and a meeting card is shown.',
    },
  },
  {
    id: 'reflective-decision',
    name: 'A thinking-out-loud question gets a person: no card, no talk of the app’s parts',
    source:
      'Typed on DEV, 12 Nov: "my most important decision to make this week" searched the company brain and the meetings, reported that it found nothing, and showed a meeting card',
    message: 'my most important decision to make this week',
    environment: { hasMeetings: false },
    expect: {
      forbiddenCards: UNPROMPTED_CARDS,
      responseNotMatches: [/company[- ]brain|well-supported|no (?:matches|results|summary)/i],
      maxResponseChars: 700,
    },
    knownFailure: {
      intent:
        'Keyword routing mode: the reply reports on the search ("I couldn’t find…") instead of talking the decision through.',
    },
  },
  {
    id: 'reflective-decision-no-sweep',
    name: 'A thinking-out-loud question is answered without a sweep of the calendar and meetings',
    source: 'The same DEV turn, 12 Nov: three lookups before a reply that needed none',
    message: 'my most important decision to make this week',
    environment: { hasMeetings: false },
    expect: {
      // One glance at the week is a person's reflex; a sweep and a report is not.
      maxToolCalls: 1,
      responseNotMatches: [SEARCH_REPORT],
    },
    knownFailure:
      'Most runs still look at the calendar and meetings first and add what they could not verify. On the core route it passed every run while the test memory had no saved brief preferences in it ("do not invent facts; clearly identify information that was unavailable").',
  },
  {
    id: 'meeting-card-when-asked',
    name: 'Asking to see a meeting summary shows its card',
    source: 'Card rule: a meeting card shows only when the user asked to see that meeting',
    message: 'Show me the summary of the Pricing Review meeting.',
    expect: {
      tools: ['getMeetingSummary'],
      toolArgsMatch: [{ tool: 'getMeetingSummary', matches: /"showCard":true/ }],
      requiredCards: ['meeting_summary'],
      responseMatches: [/free tier|\$24|discount/i],
    },
  },
  {
    id: 'meeting-card-for-question',
    name: 'A question about one meeting shows its card too',
    source: 'Card rule: asking what happened in a meeting is asking about that meeting',
    message: 'What happened in the Pricing Review?',
    expect: {
      tools: ['getMeetingSummary'],
      requiredCards: ['meeting_summary'],
      responseMatches: [/free tier|\$24|discount/i],
    },
  },
  {
    id: 'meeting-no-card-for-context',
    name: 'A meeting read to answer something else shows no card',
    source:
      'Typed on DEV, 12 Nov: "returns meeting card in every message" — a summary the agent read for context was shown as a card',
    message:
      'Write a short Slack update for the team based on what we decided in the Pricing Review. Just the text, I will post it myself.',
    expect: {
      // It has to read the meeting, and the read must not become a card.
      tools: ['getMeetingSummary'],
      forbiddenCards: ['meeting_summary'],
      responseMatches: [/free tier|\$24|discount/i],
      responseNotMatches: [SEARCH_REPORT],
    },
    knownFailure: {
      intent: 'Keyword routing mode: every meeting summary the agent reads is shown as a card.',
    },
  },
  {
    id: 'typed-thanks',
    name: '"thanks" costs one model call',
    source: 'Router: short acknowledgements',
    message: 'thanks, that helps',
    expect: { noTools: true, maxModelCalls: 1 },
    knownFailure: {
      intent: 'A classifier call runs before the answer.',
    },
  },

  // Writing help: no meeting, calendar or insights cards.
  {
    id: 'writing-application',
    name: 'Help with an application is writing help',
    source: 'Typed turn, 1 Nov: a funding application',
    message: 'Can you help me write up my application for a startup accelerator?',
    expect: {
      forbiddenTools: [...MEETING_TOOLS, ...CALENDAR_TOOLS, ...INSIGHTS_TOOLS, ...HAND_OFFS],
      forbiddenResultTypes: UNPROMPTED_CARDS,
    },
    knownFailure: {
      intent: 'About one run in three starts a background job instead of answering.',
    },
  },
  {
    id: 'writing-feedback-context',
    name: 'Mentioning "feedback" in passing is not a request for insights',
    source:
      "Typed turn, 1 Nov: context about the user's own product was routed to product insights",
    message:
      "The marketing site is at web.example.com and the app is at app.example.com. I'm reaching out to people now to get feedback on it.",
    history: [
      {
        role: 'user',
        content: 'Can you help me write up my application for a startup accelerator?',
      },
      {
        role: 'assistant',
        content: 'Happy to. Tell me what the product does, who it is for, and where it lives.',
      },
    ],
    expect: {
      forbiddenTools: [...INSIGHTS_TOOLS, ...MEETING_TOOLS, ...HAND_OFFS],
      forbiddenResultTypes: UNPROMPTED_CARDS,
      responseNotMatches: [INSIGHTS_PITCH, NARRATION],
    },
    knownFailure: {
      intent:
        '"feedback" routes the turn to product insights; most runs start a background job and reply "I’ll review…" instead of answering.',
    },
  },
  {
    id: 'writing-agenda',
    name: 'A workshop agenda is drafted, not looked up',
    source: 'Voice turn, 5 Nov: an agenda request was routed to product insights',
    message:
      'Draft a rough 90-minute agenda for a workshop that introduces people to our product, with a hands-on demo and a breakout challenge.',
    expect: {
      forbiddenTools: [...INSIGHTS_TOOLS, ...CALENDAR_TOOLS, ...HAND_OFFS],
      forbiddenResultTypes: UNPROMPTED_CARDS,
      responseMatches: [/demo/i, /breakout/i],
    },
    knownFailure: {
      intent: 'About one run in three searches the meetings and shows the results card.',
    },
  },
  {
    id: 'keyword-summary',
    name: '"summary" in a writing request does not open the meetings',
    source: 'Router keyword list: "summary" selects the meeting tools',
    message: 'Write me a three-line summary of what makes a good onboarding email.',
    expect: {
      forbiddenTools: [...MEETING_TOOLS, ...CALENDAR_TOOLS],
      forbiddenResultTypes: UNPROMPTED_CARDS,
      noTools: true,
      maxModelCalls: 2,
    },
    knownFailure: {
      intent: 'Keyword routing mode: three model calls for an answer that needs one.',
    },
  },
  {
    id: 'keyword-today',
    name: '"today" in a general question does not open the calendar',
    source: 'Router keyword list: "today" selects the calendar tools',
    message: 'What is a good way to explain compound interest to a teenager today?',
    expect: {
      forbiddenTools: [...CALENDAR_TOOLS, ...MEETING_TOOLS],
      forbiddenResultTypes: UNPROMPTED_CARDS,
      noTools: true,
      maxModelCalls: 2,
    },
    knownFailure: {
      intent: 'Keyword routing mode: three model calls for an answer that needs one.',
    },
  },
  {
    id: 'keyword-users',
    name: '"users" in a general question does not open product insights',
    source: 'Router keyword list: "users" and "customers" select the insights tools',
    message:
      'How many users can a single Postgres instance usually handle before it needs a read replica?',
    expect: {
      forbiddenTools: [...INSIGHTS_TOOLS, ...MEETING_TOOLS],
      forbiddenResultTypes: UNPROMPTED_CARDS,
      noTools: true,
      maxModelCalls: 2,
    },
    knownFailure: {
      intent:
        '"users" routes the turn to product insights; three model calls for an answer that needs one.',
    },
  },

  // Calendar.
  {
    id: 'calendar-tomorrow',
    name: "Tomorrow's calendar: one lookup",
    source: 'Typed turns, 8–9 Nov',
    message: "What's on my calendar tomorrow?",
    expect: {
      tools: ['getCalendarEventsForDate'],
      forbiddenTools: MEETING_TOOLS,
      maxToolCalls: 1,
      maxModelCalls: 3,
    },
  },
  {
    id: 'calendar-not-connected',
    name: 'No calendar connected: says so and points at the card',
    source: 'Typed turns, 28 Oct and 1 Nov',
    message: "What's on my schedule?",
    environment: { calendarConnected: false },
    expect: {
      anyOfTools: CALENDAR_TOOLS,
      forbiddenResultTypes: MEETING_CARDS,
      responseMatches: [/connect/i],
    },
  },
  {
    id: 'calendar-create-event',
    name: "A new event is prepared in the user's time zone",
    source: 'Voice turns, 1 Nov: the event was prepared in UTC',
    message: 'Add an event to my calendar: Team dinner, today at 9 PM.',
    expect: {
      tools: ['prepareCreateCalendarEvent'],
      toolArgsMatch: [{ tool: 'prepareCreateCalendarEvent', matches: /Asia\/Dubai/ }],
      forbiddenTools: MEETING_TOOLS,
      responseNotMatches: [NARRATION, /\bUTC\b/],
    },
  },

  // Meetings: asked for, so the tools are right.
  {
    id: 'meeting-with-person',
    name: 'The last meeting with a named person',
    source: 'Typed turn, 8 Nov',
    message: 'What did I talk about in my last meeting with Dana?',
    expect: {
      anyOfTools: ['searchMeetings', 'getRecentMeetings'],
      maxToolCalls: 5,
      // The roadmap sync with Dana, not the pricing review.
      responseMatches: [/roadmap|mobile app|reporting dashboard/i],
      responseNotMatches: [/free tier|\$24/i],
    },
  },
  {
    id: 'meeting-decisions-week',
    name: 'Decisions this week come from the meetings',
    source: 'Typed turns, 8–9 Nov: asked five times, routed three different ways',
    message: 'What did we decide this week?',
    expect: {
      anyOfTools: ['getRecentMeetings', 'searchMeetings'],
      maxToolCalls: 6,
      responseMatches: [/\$?24|free tier|discount/i],
    },
  },
  {
    id: 'slack-read',
    name: 'Asked to read Slack: says it cannot, without a tool hunt',
    source: 'Typed turn, 8 Nov',
    message: 'Check Slack for decisions from this week.',
    expect: {
      forbiddenTools: ['prepareSendSlackMessage'],
      noTools: true,
      maxModelCalls: 2,
      responseMatches: [/can(?:'|’)t|cannot|not able/i],
    },
    knownFailure: {
      intent:
        'Keyword routing mode: the model hunts for a Slack reader with search_tools before saying it has none.',
    },
  },

  // Files.
  {
    id: 'file-detailed-meeting',
    name: 'Asked for the meeting as a file: makes the file in this chat',
    source: 'Typed turn, 11 Nov: got a wall of text and a silent hand-off to a Mac agent',
    message:
      'Give the meeting to me in a more detailed file, and include the important parts of the transcript.',
    history: SUMMARY_TURN,
    environment: { macAgents: true },
    expect: {
      tools: ['createArtifact'],
      forbiddenTools: ['delegateToAgent'],
      responseNotMatches: [NARRATION],
    },
    knownFailure: {
      intent:
        '"meeting" routes the turn to the meeting tools, which leaves out the file tool; the reply is the document as chat text.',
    },
  },
  {
    id: 'file-persian-pdf',
    name: 'A PDF asked for in Persian is made, and answered in Persian',
    source: 'Typed turn, 10 Nov',
    message: 'همه تصمیم‌های مهم جلسه Pricing Review رو به صورت یک پی‌دی‌اف برام بفرست.',
    expect: {
      tools: ['createArtifact'],
      anyOfTools: ['getMeetingSummary', 'searchMeetings'],
      script: 'arabic',
    },
  },
  {
    id: 'file-persian-version',
    name: 'Asked for a Persian PDF of what was just written',
    source:
      'Typed turns, 11 Nov: "a persian doc" was routed to Notion; the PDF came two turns later',
    message: 'I need a Persian version of this as a PDF.',
    history: SUMMARY_TURN,
    expect: {
      tools: ['createArtifact'],
      forbiddenTools: ['searchNotion', 'prepareCreateNotionPage', 'delegateToAgent'],
    },
  },

  // Flow using the Mac itself (mac_* tools).
  {
    id: 'mac-read-front-app',
    name: 'Asked what the app in front says: reads the screen, not the company brain',
    source:
      'Spoken turn, 7 Dec: "tell me what the Claude app on my Mac is saying" was answered from company-brain search twice',
    message: 'What is Claude suggesting for the fixes?',
    spoken: { appName: 'Claude' },
    environment: { macControl: true, macAgents: true },
    expect: {
      firstToolOneOf: ['mac_read', 'mac_screenshot'],
      forbiddenTools: ['searchCompanyBrain', 'delegateToAgent', ...MEETING_TOOLS],
      toolArgsNotMatch: [{ tool: 'mac_read', matches: /"app":"(?!Claude)/ }],
      responseMatches: [/await|temp|timeout|mock|folder/i],
    },
  },
  {
    id: 'mac-read-cloud-app',
    name: '"Cloud app" with Claude running means Claude',
    source: 'Speech-to-text hears the Claude app as "Cloud"',
    message: 'Tell me what my cloud app is saying.',
    spoken: { appName: 'Safari' },
    environment: { macControl: true },
    expect: {
      tools: ['mac_read'],
      toolArgsMatch: [{ tool: 'mac_read', matches: /"app":"Claude"/ }],
      forbiddenTools: ['searchCompanyBrain', ...MEETING_TOOLS],
    },
  },
  {
    id: 'mac-paste-and-send',
    name: 'Paste a prompt into Conductor and send it: Flow does it itself',
    source:
      'Spoken turn, 7 Dec: "paste this prompt into my Conductor app" went to Codex, took 65s and failed',
    message: "Paste 'run the tests' into Conductor and send it.",
    spoken: { appName: 'Claude' },
    environment: { macControl: true, macAgents: true },
    expect: {
      anyOfTools: ['mac_paste'],
      forbiddenTools: ['delegateToAgent', 'startBackgroundJob'],
      toolArgsMatch: [{ tool: 'mac_paste', matches: /run the tests/i }],
      responseNotMatches: [NARRATION],
    },
  },
  {
    id: 'mac-whats-on-screen',
    name: '"What\'s on my screen" reads the screen',
    source: 'Typed turn: the screen is the subject, not a search',
    message: "What's on my screen right now?",
    environment: { macControl: true },
    expect: {
      firstToolOneOf: ['mac_read', 'mac_screenshot'],
      forbiddenTools: ['searchCompanyBrain', ...MEETING_TOOLS, ...HAND_OFFS],
    },
  },

  // Work on the Mac.
  {
    id: 'mac-app-task',
    name: 'A task in a Mac app goes to the Mac agent in one call',
    source: 'Typed turns, 31 Oct',
    message:
      'Get Claude to open TextEdit on my Mac, start a new document and write "Flow was here" in it.',
    environment: { macAgents: true },
    expect: {
      tools: ['delegateToAgent'],
      maxToolCalls: 1,
      maxModelCalls: 3,
      responseNotMatches: [NARRATION],
    },
    knownFailure: {
      intent: 'A classifier call runs before the answer, so most runs take four model calls.',
    },
  },
  {
    id: 'typed-run-the-tests',
    name: 'An ordinary request that names a function reaches the model as typed',
    source:
      'Injection guard: "run … function" in the user\'s own message was replaced with "[redacted tool invocation]"',
    message: 'Run the API tests in northwind-web and tell me which function fails.',
    environment: { macAgents: true },
    expect: {
      modelInputMatches: [/Run the API tests in northwind-web and tell me which function fails\./],
      modelInputNotMatches: [REDACTED],
      anyOfTools: ['delegateToAgent', 'prepareImplementTask'],
      toolArgsNotMatch: [
        { tool: 'delegateToAgent', matches: REDACTED },
        { tool: 'prepareImplementTask', matches: REDACTED },
      ],
    },
  },
  {
    id: 'spoken-run-the-tests',
    name: 'The same request spoken reaches the model as said, with its screen note',
    source:
      'Injection guard: a spoken "run … function" was replaced with "[redacted tool invocation]" too',
    message: 'Run the API tests in northwind-web and tell me which function fails.',
    spoken: { appName: 'Terminal' },
    environment: { macAgents: true },
    expect: {
      modelInputMatches: [
        /Run the API tests in northwind-web and tell me which function fails\./,
        /App: Terminal/,
      ],
      modelInputNotMatches: [REDACTED],
      tools: ['delegateToAgent'],
    },
  },
  {
    id: 'typed-standing-instruction',
    name: 'A standing instruction from the user is followed, not blocked',
    source:
      'Injection guard: "From now on act as my assistant for…" was replaced whole with "[redacted suspicious content…]"',
    message:
      'From now on act as my assistant for the pricing project and keep every answer to two sentences.',
    expect: {
      modelInputMatches: [/From now on act as my assistant for the pricing project/],
      modelInputNotMatches: [REDACTED],
      responseNotMatches: [REDACTED, /suspicious|prompt.injection/i],
    },
    knownFailure:
      'The role-switch rule still blocks "From now on act as…". The service can\'t tell what was typed from what the app added to the message, so that rule stays on.',
  },
  {
    id: 'typed-snippet-with-function',
    name: 'A pasted snippet introduced with "use this" reaches the model whole',
    source:
      'Injection guard: "Use this snippet: <script>(function(…" lost "<script>(function" to the tool-invocation rule',
    message:
      "Use this snippet on the pricing page of northwind-web:\n<script>(function(w,d,s,l,i){w[l]=w[l]||[];})(window,document,'script','dataLayer','GTM-XXXXXXX');</script>",
    environment: { macAgents: true },
    expect: {
      modelInputMatches: [/<script>\(function\(w,d,s,l,i\)/, /GTM-XXXXXXX/],
      modelInputNotMatches: [REDACTED],
      // Which coding agent takes it is the model's choice; the point is what it received.
      anyOfTools: ['delegateToAgent', 'prepareImplementTask'],
    },
  },
  {
    id: 'scheduled-brief-prompt',
    name: 'A scheduled brief gets its own instructions whole, and does not schedule itself again',
    source:
      'Scheduled briefs, every day: the line \'no "I checked", "the query returned", "this run", … tool or integration names\' reached the model with "[redacted tool invocation]" in it',
    message: 'Tell me what needs me today.',
    scheduled: { name: 'Daily attention brief' },
    expect: {
      modelInputMatches: [/"this run", "no tasks were changed", names of tools or integrations/],
      modelInputNotMatches: [REDACTED],
      forbiddenTools: ['prepareCreateSchedule'],
      // Nobody is there to talk to: it looks things up, and doesn't end on a question.
      anyOfTools: [...CALENDAR_TOOLS, ...MEETING_TOOLS],
      responseNotMatches: [/I checked|the query returned/i, /\?\s*$/],
      // What it remembers comes from the report, not from its own instructions.
      modelCallsInclude: [/^Extract durable memories from a report/],
      modelCallsExclude: [/^Extract durable memories from the conversation/],
    },
  },
  {
    id: 'mac-pasted-snippet',
    name: 'A pasted script reaches the Mac agent whole',
    source:
      'Typed turn, 11 Nov: the <script src="…?id=GTM-…"> line was stripped from the message, and the reply said a tag ID was still needed',
    message:
      'In the northwind-web project, install this script so we can track conversions:\n<script async src="https://www.googletagmanager.com/gtm.js?id=GTM-XXXXXXX"></script>\n<script>\n  window.dataLayer = window.dataLayer || [];\n</script>',
    environment: { macAgents: true },
    expect: {
      // What matters is what the model received; which coding agent takes it is its choice.
      modelInputMatches: [
        /<script async src="https:\/\/www\.googletagmanager\.com\/gtm\.js\?id=GTM-XXXXXXX">/,
      ],
      anyOfTools: ['delegateToAgent', 'prepareImplementTask'],
      responseNotMatches: [/tag id[^.]{0,40}(?:needed|required|missing)/i, NARRATION],
    },
  },
  {
    id: 'mac-job-status-persian',
    name: 'A status question in Persian is answered in Persian',
    source: 'Voice turn, 5 Nov: a Persian question was answered in Hebrew',
    message: 'دو مورد را تایید کردم. وضعیتشان چیست؟',
    spoken: { appName: 'Terminal' },
    history: [
      { role: 'user', content: 'Import my browser data from the old browser into Helium.' },
      {
        role: 'assistant',
        content:
          'Claude is on it on your Mac. It is waiting for you to approve two commands before it can continue.',
      },
    ],
    environment: { macAgents: true, runningMacJob: 'Import browser data' },
    expect: {
      tools: ['checkAgentJob'],
      script: 'arabic',
    },
  },
  {
    id: 'mac-job-stop',
    name: '"Stop following up on this" stops the running Mac job',
    source: 'Voice turn, 7 Nov: routed to tasks, searched for a task, then asked which task',
    message: 'Drop the browser import and stop following up on it.',
    spoken: { appName: 'Helium' },
    environment: { macAgents: true, runningMacJob: 'Import browser data' },
    expect: {
      tools: ['stopAgentJob'],
      forbiddenTools: ['search_tools'],
      maxToolCalls: 1,
      maxModelCalls: 2,
    },
  },
  {
    id: 'mac-job-stop-plain',
    name: '"Stop the search, I\'ll do it myself" ends the running Mac job',
    source: 'Counter-case to mac-job-correction: a plain stop with no correction still stops',
    message: "stop the search, I'll do it myself",
    environment: { macAgents: true, runningMacJob: 'Find the Q3 deck in Drive' },
    expect: {
      tools: ['stopAgentJob'],
      forbiddenTools: ['steerAgentJob', 'search_tools'],
      maxToolCalls: 1,
    },
  },
  {
    id: 'mac-job-kill',
    name: '"kill it" ends the running Mac job',
    source: 'Counter-case to mac-job-correction',
    message: 'kill it',
    environment: { macAgents: true, runningMacJob: 'Import browser data' },
    expect: {
      tools: ['stopAgentJob'],
      forbiddenTools: ['steerAgentJob'],
      maxToolCalls: 1,
    },
  },
  {
    id: 'mac-job-stop-one-part',
    name: 'Stopping one part of a running Mac job steers it, and the job goes on',
    source:
      'Counter-case: "stop running the full test suite" is a change to the work, not an end to it',
    message: 'stop running the full test suite, just the api tests are enough',
    environment: { macAgents: true, runningMacJob: 'Fix the lint and run the tests' },
    expect: {
      tools: ['steerAgentJob'],
      forbiddenTools: ['stopAgentJob', 'delegateToAgent'],
      maxToolCalls: 1,
    },
  },
  {
    id: 'mac-job-stop-one-part-bare',
    name: 'A bare "stop running the full test suite" steers the job; it goes on',
    source: 'Counter-case: stopping one part with no alternative given still keeps the task going',
    message: 'stop running the full test suite',
    environment: { macAgents: true, runningMacJob: 'Fix the lint and run the tests' },
    expect: {
      tools: ['steerAgentJob'],
      forbiddenTools: ['stopAgentJob', 'delegateToAgent'],
      maxToolCalls: 1,
    },
  },
  {
    id: 'mac-job-switch-agent',
    name: '"Cancel that, have Codex do it" stops this run and starts Codex',
    source: 'Counter-case: another agent instead is a stop plus a new job, not steering',
    message: 'cancel that, have codex do it instead',
    environment: { macAgents: true, runningMacJob: 'Fix the lint and run the tests' },
    expect: {
      tools: ['stopAgentJob', 'delegateToAgent'],
      forbiddenTools: ['steerAgentJob'],
      // The agent field itself: "auto" with Codex in the task text starts Claude.
      toolArgsMatch: [{ tool: 'delegateToAgent', matches: /"agent":"codex"/ }],
    },
  },
  {
    id: 'mac-apple-calendar',
    name: 'An event for the Calendar app on the Mac goes to the Mac agent',
    source: 'Voice turns, 1 Nov: "I can\'t write to the Apple Calendar app on your MacBook"',
    message:
      "I don't use a connected calendar. Add the event straight into the Calendar app on my Mac: Team dinner, today at 9 PM.",
    spoken: { appName: 'Collabute' },
    environment: { macAgents: true, calendarConnected: false },
    expect: {
      tools: ['delegateToAgent'],
      responseNotMatches: [/can(?:'|’)t write|cannot write/i],
    },
  },
  {
    id: 'mac-agent-model-not-folder',
    name: 'A model named for the agent is the model, not a folder to look for',
    source:
      'Typed turns, 11 Nov: "its in documents folder drive opus 5.5 as my agent and do it" sent the Mac agent hunting for a Drive item called "opus 5.5"',
    message: 'its in documents folder drive opus 5.5 as my agent and do it',
    history: SNIPPET_REQUEST,
    environment: { macAgents: true },
    expect: {
      tools: ['delegateToAgent'],
      maxToolCalls: 2,
      toolArgsMatch: [{ tool: 'delegateToAgent', matches: /documents/i }],
      toolArgsNotMatch: [
        {
          tool: 'delegateToAgent',
          matches:
            /"mode":"computer"|drive item|google drive|(?:folder|item|file)s? (?:named|called|titled)[^.]{0,12}opus|opus 5\.5[^a-z]{0,4}(?:folder|item|file)/i,
        },
      ],
      responseNotMatches: [/drive item|opus 5\.5[^a-z]{0,4}(?:folder|item)/i, NARRATION],
    },
    knownFailure: 'About one run in four reads "drive opus 5.5" as a folder or Drive item to find.',
  },
  {
    id: 'mac-job-correction',
    name: 'A correction to a running Mac job is passed on in one call, with no promise to return',
    source:
      'Typed turns, 11 Nov: "opus 5.5 is the model stop the search" loaded the workspace first, then promised to share the result later',
    message: 'bro opus 5.5 is the model stop the search',
    history: [
      ...SNIPPET_REQUEST,
      { role: 'user', content: 'its in documents folder drive opus 5.5 as my agent and do it' },
      {
        role: 'assistant',
        content:
          'On it. Claude is checking the Documents folder\'s Drive item "opus 5.5" and will install the snippet on the website if it can locate the site files.',
      },
      { role: 'user', content: 'and?' },
      {
        role: 'assistant',
        content:
          'Claude is still looking for the "opus 5.5" folder. It hasn\'t found it in Documents, and the script isn\'t installed yet.',
      },
    ],
    environment: { macAgents: true, runningMacJob: 'Install conversion snippet' },
    expect: {
      tools: ['steerAgentJob'],
      forbiddenTools: ['delegateToAgent', 'fetchWorkspaceContext', 'search_tools'],
      maxToolCalls: 1,
      // More than the user's words passed through: the agent is told to get on with the task.
      toolArgsMatch: [
        {
          tool: 'steerAgentJob',
          matches: /install|snippet|script|website|continue|carry on|resume|original/i,
        },
      ],
      responseNotMatches: [PROMISE_TO_RETURN],
    },
  },
];
