import { Injectable, Logger } from '@nestjs/common';
import { and, eq, ilike, or } from 'drizzle-orm';
import type { CalendarEvent } from '../database';
import { DrizzleService, meetingSearchChunks, meetings, organizations } from '../database';
import {
  GatewayMemoryClient,
  ParticipantContextClient,
  type RelationshipContextResponse,
} from '../common';
import { fetchHomepageSnippet, type HomepageSnippet } from './homepage-snippet';
import {
  companyMemoryLines,
  groupOutsideCompanies,
  stripAudienceLabel,
  type OutsideCompanyGroup,
} from './meeting-prep-facts';

export interface PrepPersonFact {
  name: string;
  email: string;
  isInternalUser: boolean;
  sharedMeetings: Array<{ meetingId: string; title: string; summary?: string }>;
  jointDecisions: Array<{ title: string }>;
  openSharedTasks: Array<{ title: string; status: string }>;
  topics: string[];
  knownContext: string | null;
}

export interface PrepCompanyFact {
  domain: string;
  name: string;
  attendees: Array<{ email: string; name: string | null }>;
  companyBrain: Array<{ title: string; excerpt: string }>;
  meetings: Array<{ meetingId: string; title: string; excerpt: string }>;
  memory: string[];
  homepage: HomepageSnippet | null;
}

export interface PrepOpenProblem {
  kind: 'blocker' | 'decision_request';
  title: string;
  detail: string;
  sourceMeetingId: string | null;
  sourceMeetingTitle: string | null;
}

/** Booking-tool context; form answers are personal data and must not be logged. */
export interface MeetingPrepBookingContext {
  eventType: string | null;
  bookingFormAnswers: Array<{ question: string; answer: string }>;
}

export interface MeetingPrepFacts {
  meeting: { title: string; startsAt: string; booking?: MeetingPrepBookingContext };
  organization: { name: string; primaryDomain: string | null };
  you: {
    recentMeetings: Array<{ meetingId: string; title: string; summary?: string }>;
    openTasks: Array<{ title: string; status: string }>;
  };
  people: PrepPersonFact[];
  openProblems: PrepOpenProblem[];
  companies: PrepCompanyFact[];
  thin: boolean;
}

interface BuildPrepFactsInput {
  event: CalendarEvent;
  participants: Array<{ email?: string; name?: string }>;
  relationship: RelationshipContextResponse | null;
  booking?: MeetingPrepBookingContext | null;
}

const EXCERPT_LIMIT = 280;

@Injectable()
export class MeetingPrepFactsService {
  private readonly logger = new Logger(MeetingPrepFactsService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly gatewayMemory: GatewayMemoryClient,
    private readonly participantContext: ParticipantContextClient,
  ) {}

  async build(input: BuildPrepFactsInput): Promise<MeetingPrepFacts> {
    const organization = await this.loadOrganization(input.event.organizationId);
    const internalByEmail = new Map(
      (input.relationship?.participants ?? []).map((participant) => [
        participant.email.trim().toLowerCase(),
        participant.isInternalUser,
      ]),
    );
    const attendees = input.participants.flatMap((participant) => {
      const email = participant.email?.trim().toLowerCase();
      if (!email) return [];
      return [
        {
          email,
          name: participant.name?.trim() || null,
          isInternalUser: internalByEmail.get(email) ?? false,
        },
      ];
    });
    const companies = groupOutsideCompanies(attendees, organization.primaryDomain, {
      relationshipLoaded: input.relationship !== null,
    });
    const thin = !input.relationship || input.relationship.thin;
    const [openProblems, companyFacts] = await Promise.all([
      this.loadOpenProblems(
        input.event.organizationId,
        attendees.map((attendee) => attendee.email),
      ),
      Promise.all(
        companies.slice(0, 4).map((company) => this.loadCompanyFact(input.event, company, thin)),
      ),
    ]);

    return {
      meeting: {
        title: input.event.title,
        startsAt: input.event.startTime.toISOString(),
        ...(input.booking ? { booking: input.booking } : {}),
      },
      organization,
      you: {
        recentMeetings: (input.relationship?.self.recentMeetings ?? [])
          .slice(0, 5)
          .map((meeting) => ({
            meetingId: meeting.id,
            title: meeting.title,
            ...(meeting.summary ? { summary: meeting.summary } : {}),
          })),
        openTasks: (input.relationship?.self.openTasks ?? []).slice(0, 5).map((task) => ({
          title: task.title,
          status: task.status,
        })),
      },
      people: (input.relationship?.participants ?? []).map((participant) => ({
        name: participant.name || participant.email,
        email: participant.email,
        isInternalUser: participant.isInternalUser,
        sharedMeetings: participant.sharedMeetings.slice(0, 5).map((meeting) => ({
          meetingId: meeting.id,
          title: meeting.title,
          ...(meeting.summary ? { summary: meeting.summary } : {}),
        })),
        jointDecisions: participant.jointDecisions.slice(0, 5).map((decision) => ({
          title: decision.title,
        })),
        openSharedTasks: participant.openSharedTasks.slice(0, 5).map((task) => ({
          title: task.title,
          status: task.status,
        })),
        topics: participant.commonTopics
          .map((topic) => topic.name)
          .filter(Boolean)
          .slice(0, 5),
        knownContext: stripAudienceLabel(participant.knownContext),
      })),
      openProblems,
      companies: companyFacts,
      thin,
    };
  }

  private async loadOrganization(
    organizationId: string | null,
  ): Promise<MeetingPrepFacts['organization']> {
    if (!organizationId) return { name: '', primaryDomain: null };

    const [organization] = await this.drizzle.db
      .select({
        name: organizations.name,
        primaryDomain: organizations.primaryDomain,
      })
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .limit(1);

    return {
      name: organization?.name ?? '',
      primaryDomain: organization?.primaryDomain ?? null,
    };
  }

  private async loadOpenProblems(
    organizationId: string | null,
    emails: string[],
  ): Promise<PrepOpenProblem[]> {
    if (!organizationId || emails.length === 0) return [];

    const problems = await this.participantContext.getOpenProblems({
      organizationId,
      attendeeEmails: emails,
    });

    return problems.map((problem) => ({
      kind: problem.kind,
      title: problem.title,
      detail: problem.detail,
      sourceMeetingId: problem.sourceMeetingId,
      sourceMeetingTitle: problem.sourceMeetingTitle,
    }));
  }

  private async loadCompanyFact(
    event: CalendarEvent,
    company: OutsideCompanyGroup,
    thin: boolean,
  ): Promise<PrepCompanyFact> {
    const organizationId = event.organizationId;
    const [companyBrain, meetingHits, memory, homepage] = await Promise.all([
      organizationId ? this.searchCompanyBrain(organizationId, company) : Promise.resolve([]),
      organizationId ? this.searchMeetings(organizationId, company) : Promise.resolve([]),
      organizationId
        ? this.searchMemory(event.userId, organizationId, company)
        : Promise.resolve([]),
      thin ? fetchHomepageSnippet(company.domain) : Promise.resolve(null),
    ]);

    return {
      domain: company.domain,
      name: company.name,
      attendees: company.attendees,
      companyBrain,
      meetings: meetingHits,
      memory,
      homepage,
    };
  }

  private async searchCompanyBrain(
    organizationId: string,
    company: OutsideCompanyGroup,
  ): Promise<PrepCompanyFact['companyBrain']> {
    try {
      const result = await this.gatewayMemory.searchCompanyBrain({
        organizationId,
        query: `${company.name} ${company.domain}`,
        limit: 3,
      });
      return result.results.slice(0, 3).map((hit) => ({
        title: hit.sourceTitle,
        excerpt: clip(hit.excerpt),
      }));
    } catch (error) {
      this.logger.warn(`Company brain search failed for ${company.domain}`, error);
      return [];
    }
  }

  private async searchMeetings(
    organizationId: string,
    company: OutsideCompanyGroup,
  ): Promise<PrepCompanyFact['meetings']> {
    const namePattern = likePattern(company.name);
    const domainPattern = likePattern(company.domain);
    const matchers = [
      namePattern ? ilike(meetings.title, namePattern) : null,
      namePattern ? ilike(meetingSearchChunks.text, namePattern) : null,
      domainPattern ? ilike(meetingSearchChunks.text, domainPattern) : null,
    ].filter((matcher) => matcher !== null);
    if (matchers.length === 0) return [];

    try {
      const rows = await this.drizzle.db
        .select({
          meetingId: meetings.id,
          title: meetings.title,
          excerpt: meetingSearchChunks.text,
        })
        .from(meetingSearchChunks)
        .innerJoin(meetings, eq(meetings.id, meetingSearchChunks.meetingId))
        .where(and(eq(meetings.organizationId, organizationId), or(...matchers)))
        .limit(6);

      const seen = new Set<string>();
      const hits: PrepCompanyFact['meetings'] = [];
      for (const row of rows) {
        const title = row.title?.trim() || 'Meeting';
        if (seen.has(row.meetingId)) continue;
        seen.add(row.meetingId);
        hits.push({ meetingId: row.meetingId, title, excerpt: clip(row.excerpt) });
        if (hits.length === 3) break;
      }
      return hits;
    } catch (error) {
      this.logger.warn(`Meeting search failed for ${company.domain}`, error);
      return [];
    }
  }

  private async searchMemory(
    userId: string,
    organizationId: string,
    company: OutsideCompanyGroup,
  ): Promise<string[]> {
    const memory = await this.gatewayMemory.getMemory({
      userId,
      organizationId,
      intentType: 'qa',
      query: `${company.name} ${company.domain}`,
      purpose: 'background',
    });
    return companyMemoryLines(memory, company).map((line) => clip(line));
  }
}

function clip(value: string): string {
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return trimmed.length > EXCERPT_LIMIT ? `${trimmed.slice(0, EXCERPT_LIMIT - 1)}…` : trimmed;
}

function likePattern(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length < 3) return null;
  return `%${trimmed.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}
