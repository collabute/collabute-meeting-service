import {
  collectPrepSources,
  companyMemoryLines,
  groundPrepSubjects,
  groupOutsideCompanies,
  prepFactsForModel,
  stripImageUrls,
} from './meeting-prep-facts';

describe('groupOutsideCompanies', () => {
  it('groups non-internal attendees by domain outside the organization', () => {
    const groups = groupOutsideCompanies(
      [
        { email: 'ada@acme.com', name: 'Ada', isInternalUser: false },
        { email: 'leo@acme.com', name: 'Leo', isInternalUser: false },
        { email: 'sam@collabute.com', name: 'Sam', isInternalUser: true },
        { email: 'pat@collabute.com', name: 'Pat', isInternalUser: false },
      ],
      'collabute.com',
    );

    expect(groups).toEqual([
      {
        domain: 'acme.com',
        name: 'Acme',
        attendees: [
          { email: 'ada@acme.com', name: 'Ada' },
          { email: 'leo@acme.com', name: 'Leo' },
        ],
      },
    ]);
  });

  it('returns no company when every attendee is internal or on our domain', () => {
    expect(
      groupOutsideCompanies(
        [{ email: 'sam@collabute.com', name: 'Sam', isInternalUser: true }],
        'www.collabute.com',
      ),
    ).toEqual([]);
  });

  it('does not group public mail domains', () => {
    expect(
      groupOutsideCompanies(
        [
          { email: 'ada@gmail.com', name: 'Ada', isInternalUser: false },
          { email: 'leo@yahoo.co.uk', name: 'Leo', isInternalUser: false },
          { email: 'sam@proton.me', name: 'Sam', isInternalUser: false },
          { email: 'pat@acme.com', name: 'Pat', isInternalUser: false },
        ],
        'collabute.com',
      ),
    ).toEqual([
      {
        domain: 'acme.com',
        name: 'Acme',
        attendees: [{ email: 'pat@acme.com', name: 'Pat' }],
      },
    ]);
  });

  it('skips company grouping when relationship context did not load', () => {
    expect(
      groupOutsideCompanies(
        [{ email: 'ada@acme.com', name: 'Ada', isInternalUser: false }],
        'collabute.com',
        { relationshipLoaded: false },
      ),
    ).toEqual([]);
  });
});

describe('groundPrepSubjects', () => {
  const facts = {
    people: [{ name: 'Ada Lovelace', email: 'ada@acme.com' }],
    companies: [{ domain: 'acme.com', name: 'Acme' }],
  };

  it('keeps subjects that exist in the facts and adds a missing company', () => {
    expect(
      groundPrepSubjects(
        [
          { kind: 'person', label: 'Ada Lovelace', domain: null },
          { kind: 'company', label: 'Invented Co', domain: 'nope.com' },
        ],
        facts,
      ),
    ).toEqual([
      { kind: 'person', label: 'Ada Lovelace', domain: null },
      { kind: 'company', label: 'Acme', domain: 'acme.com' },
    ]);
  });

  it('does not keep a public mail domain as a company subject', () => {
    expect(
      groundPrepSubjects(
        [{ kind: 'company', label: 'Gmail', domain: 'gmail.com' }],
        {
          people: [],
          companies: [
            { domain: 'gmail.com', name: 'Gmail' },
            { domain: 'acme.com', name: 'Acme' },
          ],
        },
      ),
    ).toEqual([{ kind: 'company', label: 'Acme', domain: 'acme.com' }]);
  });
});

describe('prepFactsForModel', () => {
  it('omits logo URLs before the facts reach the model', () => {
    const facts = prepFactsForModel({
      companies: [
        {
          domain: 'acme.com',
          name: 'Acme',
          logoUrl: 'https://www.google.com/s2/favicons?domain=acme.com&sz=128',
        },
      ],
    });

    expect(facts.companies[0]).toEqual({ domain: 'acme.com', name: 'Acme' });
    expect(JSON.stringify(facts)).not.toContain('http');
  });
});

describe('stripImageUrls', () => {
  it('removes favicon and image URLs and leaves other text', () => {
    expect(
      stripImageUrls(
        'Ask about pricing. https://www.google.com/s2/favicons?domain=acme.com&sz=128 See https://acme.com/logo.png and the note https://acme.com/about.',
      ),
    ).toBe('Ask about pricing. See and the note https://acme.com/about.');
  });
});

describe('companyMemoryLines', () => {
  const company = { domain: 'acme.com', name: 'Acme' };

  it('keeps memories and decisions that name the company and drops prompt text', () => {
    expect(
      companyMemoryLines(
        {
          memories: [{ content: 'Acme owes us a security review.' }, { content: 'Unrelated note' }],
          structuredContext: {
            recentDecisions: [{ title: 'Renew Acme', description: 'Waiting on their counsel' }],
            systemPromptAddendum: 'Autonomy policy: ask_first. Acme',
          },
        },
        company,
      ),
    ).toEqual(['Acme owes us a security review.', 'Renew Acme. Waiting on their counsel']);
  });

  it('does not treat a short company name as a substring', () => {
    expect(
      companyMemoryLines(
        {
          memories: [{ content: 'The metadata service is down.' }],
          structuredContext: {},
        },
        { domain: 'meta.com', name: 'Meta' },
      ),
    ).toEqual([]);
  });
});

describe('collectPrepSources', () => {
  it('keeps meeting ids from facts, capped and without duplicates', () => {
    const sources = collectPrepSources({
      you: { recentMeetings: [{ meetingId: 'meet-1', title: 'Kickoff' }] },
      people: [{ sharedMeetings: [{ meetingId: 'meet-1', title: 'Kickoff' }] }],
      openProblems: [{ sourceMeetingId: 'meet-2', sourceMeetingTitle: 'Pricing review' }],
      companies: [{ meetings: [{ meetingId: 'meet-3', title: 'Acme sync' }] }],
    });

    expect(sources).toEqual([
      { meetingId: 'meet-1', title: 'Kickoff' },
      { meetingId: 'meet-2', title: 'Pricing review' },
      { meetingId: 'meet-3', title: 'Acme sync' },
    ]);
  });

  it('returns nothing when facts have no meeting ids', () => {
    expect(collectPrepSources({ people: [{ sharedMeetings: [{ title: 'Untitled' }] }] })).toEqual(
      [],
    );
  });
});
