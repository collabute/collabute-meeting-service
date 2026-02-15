import { parseToolPickerResponse } from './tool-router';

describe('parseToolPickerResponse', () => {
  const allowedTools = [
    'getRecentMeetings',
    'getMeetingSummary',
    'searchMeetings',
  ];

  it('filters to allowed tools from JSON', () => {
    const response = `\`\`\`json
{
  "tools": ["getRecentMeetings", "getMeetingSummary", "unknownTool"]
}
\`\`\``;

    const result = parseToolPickerResponse(response, allowedTools);

    expect(result).toEqual(['getRecentMeetings', 'getMeetingSummary']);
  });

  it('falls back to matching tool names in plain text', () => {
    const response =
      'Use getRecentMeetings first, then getMeetingSummary for details.';

    const result = parseToolPickerResponse(response, allowedTools);

    expect(result).toEqual(['getRecentMeetings', 'getMeetingSummary']);
  });

  it('returns empty array when no tools match', () => {
    const response = '{"tools":["unknownTool"]}';

    const result = parseToolPickerResponse(response, allowedTools);

    expect(result).toEqual([]);
  });
});
