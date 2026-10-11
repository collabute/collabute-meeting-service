import { normalizeName, resolveMessageTarget, slackChannelMessageUrl } from './message-target';
import type { MessageDirectory } from './message-target';

const directory: MessageDirectory = {
  slackChannels: [
    { id: 'C0LAUNCH01', name: 'launch', isPrivate: false, isMember: true },
    { id: 'C0SECRET01', name: 'exec-staff', isPrivate: true, isMember: false },
  ],
  slackUsers: [
    { id: 'U0MAYA0001', name: 'maya', realName: 'Maya Ross', isBot: false, isDeleted: false },
    { id: 'U0MAYA0002', name: 'mayap', realName: 'Maya Patel', isBot: false, isDeleted: false },
    { id: 'U0SARA0001', name: 'sara', realName: 'Sara Chen', isBot: false, isDeleted: false },
    { id: 'U0BOT00001', name: 'sarabot', realName: 'Sara Bot', isBot: true, isDeleted: false },
  ],
  teamsChannels: [
    {
      id: '19:design@thread.tacv2',
      teamId: 't1',
      teamName: 'Product',
      name: 'Design Review',
      channelType: 'standard',
      appInstalled: true,
    },
  ],
  teamsUsers: [
    { id: 'aad_dana', displayName: 'Dana Okafor' },
    { id: 'aad_sara', displayName: 'Sara Chen' },
  ],
};

describe('resolveMessageTarget', () => {
  it('finds a Slack channel by name, with or without the hash', () => {
    for (const channel of ['#launch', 'Launch', ' launch ']) {
      expect(resolveMessageTarget({ channel }, directory)).toEqual({
        target: { platform: 'slack', kind: 'channel', id: 'C0LAUNCH01', label: '#launch' },
      });
    }
  });

  it('falls back to a Teams channel when Slack has none', () => {
    expect(resolveMessageTarget({ channel: 'design review' }, directory)).toEqual({
      target: {
        platform: 'teams',
        kind: 'channel',
        id: '19:design@thread.tacv2',
        label: 'Design Review',
      },
    });
  });

  it('says why a channel cannot be used', () => {
    expect(resolveMessageTarget({ channel: 'exec-staff' }, directory)).toEqual({
      error: "Collabute isn't a member of #exec-staff in Slack",
    });
    expect(resolveMessageTarget({ channel: 'nowhere' }, directory)).toEqual({
      error: 'No Slack or Teams channel called "nowhere"',
    });
  });

  it('uses a Slack conversation id as is', () => {
    expect(resolveMessageTarget({ channel: 'C0LAUNCH01' }, directory)).toMatchObject({
      target: { id: 'C0LAUNCH01', label: '#launch' },
    });
  });

  it('finds a person by full name, or by first name when only one matches', () => {
    expect(resolveMessageTarget({ recipientName: 'Maya Ross' }, directory)).toEqual({
      target: { platform: 'slack', kind: 'user', id: 'U0MAYA0001', label: 'Maya Ross' },
    });
    expect(resolveMessageTarget({ recipientName: 'sara' }, directory)).toMatchObject({
      target: { id: 'U0SARA0001' },
    });
  });

  it('matches a Slack handle only when written as one', () => {
    expect(resolveMessageTarget({ recipientName: '@maya' }, directory)).toMatchObject({
      target: { id: 'U0MAYA0001', label: 'Maya Ross' },
    });
  });

  it('refuses to guess between two people', () => {
    expect(resolveMessageTarget({ recipientName: 'Maya' }, directory)).toEqual({
      error: 'More than one person matches "Maya"',
    });
  });

  it('finds someone who is only in Teams', () => {
    expect(resolveMessageTarget({ recipientName: 'Dana' }, directory)).toEqual({
      target: { platform: 'teams', kind: 'user', id: 'aad_dana', label: 'Dana Okafor' },
    });
  });

  it('uses Slack when the person is in both, since Slack messages can be linked', () => {
    expect(resolveMessageTarget({ recipientName: 'Sara Chen' }, directory)).toMatchObject({
      target: { platform: 'slack', id: 'U0SARA0001' },
    });
  });

  it('says when no one matches anywhere', () => {
    expect(resolveMessageTarget({ recipientName: 'Priya' }, directory)).toEqual({
      error: 'No one called "Priya" in Slack or Teams',
    });
  });

  it('needs somewhere to send', () => {
    expect(resolveMessageTarget({}, directory)).toEqual({
      error: 'The action does not say where to send the message',
    });
  });
});

describe('message target helpers', () => {
  it('normalizes names for comparison', () => {
    expect(normalizeName('  #Design_Review ')).toBe('design-review');
  });

  it('links channel messages but not DMs sent to a user id', () => {
    expect(slackChannelMessageUrl('C0LAUNCH01', '1696512345.123456')).toBe(
      'https://slack.com/archives/C0LAUNCH01/p1696512345123456',
    );
    expect(slackChannelMessageUrl('U0MAYA0001', '1696512345.123456')).toBeNull();
  });
});
