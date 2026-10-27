import { isArtifactRequest, mayBeArtifactRequest } from './artifact-intent';

describe('isArtifactRequest', () => {
  it.each([
    'Make me a PDF of the Q3 plan',
    'Can you turn this recap into a Word doc?',
    'Export the meeting summary as a PDF',
    'Create a one-pager for the launch',
    'Generate an image of a lighthouse at dawn for my slide',
    'Build an HTML page that compares the three vendors',
    'Draft a printable handout for the workshop',
    'یک پی‌دی‌اف از خلاصه جلسه بساز',
    'یک تصویر برای اسلاید درست کن',
    'أنشئ ملف pdf لخطة الربع الثالث',
  ])('routes "%s" to artifacts', (message) => {
    expect(isArtifactRequest(message)).toBe(true);
  });

  it.each([
    'Summarize the attached PDF',
    'What did we decide in the pricing meeting?',
    'What is on my calendar tomorrow?',
    'In a word, how did the launch go?',
    'خلاصه جلسه دیروز چه بود؟',
  ])('leaves "%s" alone', (message) => {
    expect(isArtifactRequest(message)).toBe(false);
  });
});

describe('mayBeArtifactRequest', () => {
  it.each([
    'Make me a document from this meeting',
    'Create a report of the action items',
    'Write a proposal based on what we discussed',
    'Draft a memo for the team about the decisions',
    'Make a deck from the meeting notes',
    'Export the summary as a PDF',
    'یک گزارش از این جلسه بساز',
  ])('asks the classifier about "%s"', (message) => {
    expect(mayBeArtifactRequest(message)).toBe(true);
  });

  it.each([
    'What did we decide in the pricing meeting?',
    'Summarize the attached document',
    'Who owns the report?',
  ])('leaves "%s" alone', (message) => {
    expect(mayBeArtifactRequest(message)).toBe(false);
  });
});
