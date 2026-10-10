import type {
  SlackChannel,
  SlackUser,
  TeamsChannel,
} from '../../common/clients/communication-service.client';

/**
 * Turns the free-text destination a detected SEND_MESSAGE action carries
 * ("#launch", "Maya") into a concrete Slack or Teams destination.
 */

export type MessageTarget =
  | { platform: 'slack'; kind: 'channel'; id: string; label: string }
  | { platform: 'slack'; kind: 'user'; id: string; label: string }
  | { platform: 'teams'; kind: 'channel'; id: string; label: string };

export type MessageTargetResolution = { target: MessageTarget } | { error: string };

export interface MessageDirectory {
  slackChannels: SlackChannel[];
  slackUsers: SlackUser[];
  teamsChannels: TeamsChannel[];
}

const SLACK_CONVERSATION_ID = /^[CGD][A-Z0-9]{8,}$/;

export function normalizeName(value: string): string {
  return value
    .trim()
    .replace(/^[#@]+/, '')
    .toLowerCase()
    .replace(/[\s_-]+/g, '-');
}

export function resolveMessageTarget(
  request: { channel?: string | null; recipientName?: string | null },
  directory: MessageDirectory,
): MessageTargetResolution {
  const channel = request.channel?.trim();
  if (channel) return resolveChannel(channel, directory);

  const person = request.recipientName?.trim();
  if (person) return resolvePerson(person, directory.slackUsers);

  return { error: 'The action does not say where to send the message' };
}

function resolveChannel(channel: string, directory: MessageDirectory): MessageTargetResolution {
  if (SLACK_CONVERSATION_ID.test(channel)) {
    const known = directory.slackChannels.find((candidate) => candidate.id === channel);
    return {
      target: {
        platform: 'slack',
        kind: 'channel',
        id: channel,
        label: known ? `#${known.name}` : channel,
      },
    };
  }

  const wanted = normalizeName(channel);
  const slack = directory.slackChannels.filter(
    (candidate) => normalizeName(candidate.name) === wanted,
  );
  const slackMember = slack.find((candidate) => candidate.isMember);
  if (slackMember) {
    return {
      target: {
        platform: 'slack',
        kind: 'channel',
        id: slackMember.id,
        label: `#${slackMember.name}`,
      },
    };
  }

  const teams = directory.teamsChannels.filter(
    (candidate) => candidate.appInstalled && normalizeName(candidate.name) === wanted,
  );
  if (teams.length === 1) {
    return {
      target: { platform: 'teams', kind: 'channel', id: teams[0].id, label: teams[0].name },
    };
  }
  if (teams.length > 1) {
    const where = teams.map((candidate) => candidate.teamName ?? candidate.teamId).join(', ');
    return { error: `More than one Teams channel is called "${channel}" (${where})` };
  }

  if (slack.length > 0) {
    return { error: `Collabute isn't a member of #${slack[0].name} in Slack` };
  }
  return { error: `No Slack or Teams channel called "${channel}"` };
}

function resolvePerson(person: string, users: SlackUser[]): MessageTargetResolution {
  const wanted = normalizeName(person);
  // "@maya" names a Slack handle; a spoken "Maya" is a first name, and
  // whoever claimed the handle isn't necessarily the Maya meant.
  const byHandle = person.trim().startsWith('@');
  const people = users.filter((user) => !user.isBot && !user.isDeleted);

  const exact = people.filter((user) =>
    (byHandle ? [user.name] : fullNamesOf(user)).some((name) => normalizeName(name) === wanted),
  );
  const matches =
    exact.length > 0 || byHandle
      ? exact
      : // "Maya" for Maya Ross, but only when it points at one person.
        people.filter((user) =>
          fullNamesOf(user).some((name) => normalizeName(name).split('-')[0] === wanted),
        );

  if (matches.length === 1) {
    const [user] = matches;
    return {
      target: {
        platform: 'slack',
        kind: 'user',
        id: user.id,
        label: fullNamesOf(user)[0] ?? user.name,
      },
    };
  }
  if (matches.length > 1) {
    return { error: `More than one person in Slack matches "${person}"` };
  }
  return { error: `No one called "${person}" in Slack` };
}

function fullNamesOf(user: SlackUser): string[] {
  return [user.realName, user.profile?.realName, user.profile?.displayName].filter(
    (name): name is string => Boolean(name?.trim()),
  );
}

/** A link to a Slack channel message; DMs sent to a user id have no stable link. */
export function slackChannelMessageUrl(channelId: string, messageTs: string): string | null {
  if (!/^[CG][A-Z0-9]{8,}$/.test(channelId) || !/^\d+\.\d+$/.test(messageTs)) return null;
  return `https://slack.com/archives/${channelId}/p${messageTs.replace('.', '')}`;
}
