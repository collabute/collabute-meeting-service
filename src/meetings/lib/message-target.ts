import type {
  SlackChannel,
  SlackUser,
  TeamsChannel,
  TeamsUser,
} from '../../common/clients/communication-service.client';

/**
 * Turns the free-text destination a detected SEND_MESSAGE action carries
 * ("#launch", "Maya") into a concrete Slack or Teams destination.
 */

export type MessageTarget =
  | { platform: 'slack'; kind: 'channel'; id: string; label: string }
  | { platform: 'slack'; kind: 'user'; id: string; label: string }
  | { platform: 'teams'; kind: 'channel'; id: string; label: string }
  | { platform: 'teams'; kind: 'user'; id: string; label: string };

export type MessageTargetResolution = { target: MessageTarget } | { error: string };

export interface MessageDirectory {
  slackChannels: SlackChannel[];
  slackUsers: SlackUser[];
  teamsChannels: TeamsChannel[];
  teamsUsers: TeamsUser[];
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
  if (person) return resolvePerson(person, directory);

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

/**
 * A person can be in Slack, Teams or both. One clear match wins; when both
 * platforms have exactly one match it is almost always the same person, and
 * Slack is used because its messages can be linked to.
 */
function resolvePerson(person: string, directory: MessageDirectory): MessageTargetResolution {
  const slack = matchPeople(
    person,
    directory.slackUsers.filter((user) => !user.isBot && !user.isDeleted),
    slackFullNames,
    (user) => user.name,
  );
  const teams = matchPeople(
    person,
    directory.teamsUsers,
    (user) => [user.displayName].filter(Boolean),
    () => null,
  );

  if (slack.length > 1 || (slack.length === 0 && teams.length > 1)) {
    return { error: `More than one person matches "${person}"` };
  }
  if (slack.length === 1) {
    const [user] = slack;
    return {
      target: {
        platform: 'slack',
        kind: 'user',
        id: user.id,
        label: slackFullNames(user)[0] ?? user.name,
      },
    };
  }
  if (teams.length === 1) {
    const [user] = teams;
    return { target: { platform: 'teams', kind: 'user', id: user.id, label: user.displayName } };
  }
  return { error: `No one called "${person}" in Slack or Teams` };
}

/**
 * Exact full name first; otherwise a unique first-name match ("Maya" for Maya
 * Ross). "@maya" names a Slack handle; a spoken "Maya" is a first name, and
 * whoever claimed the handle isn't necessarily the Maya meant.
 */
function matchPeople<T>(
  person: string,
  people: T[],
  fullNames: (person: T) => string[],
  handle: (person: T) => string | null,
): T[] {
  const wanted = normalizeName(person);
  if (person.trim().startsWith('@')) {
    return people.filter((candidate) => {
      const name = handle(candidate);
      return name !== null && normalizeName(name) === wanted;
    });
  }

  const exact = people.filter((candidate) =>
    fullNames(candidate).some((name) => normalizeName(name) === wanted),
  );
  if (exact.length > 0) return exact;
  return people.filter((candidate) =>
    fullNames(candidate).some((name) => normalizeName(name).split('-')[0] === wanted),
  );
}

function slackFullNames(user: SlackUser): string[] {
  return [user.realName, user.profile?.realName, user.profile?.displayName].filter(
    (name): name is string => Boolean(name?.trim()),
  );
}

/** A link to a Slack channel message; DMs sent to a user id have no stable link. */
export function slackChannelMessageUrl(channelId: string, messageTs: string): string | null {
  if (!/^[CG][A-Z0-9]{8,}$/.test(channelId) || !/^\d+\.\d+$/.test(messageTs)) return null;
  return `https://slack.com/archives/${channelId}/p${messageTs.replace('.', '')}`;
}
