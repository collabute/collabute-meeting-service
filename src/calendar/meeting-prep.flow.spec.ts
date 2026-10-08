/**
 * Pre-meeting prep flow against a real Postgres. Runs only when
 * PREP_FLOW_DATABASE_URL is set (and DATABASE_URL points at the same scratch DB).
 * AI generation, DM transport and WebSocket fan-out are the only fakes.
 */
jest.mock('nanoid', () => ({ nanoid: () => `n${Math.random().toString(36).slice(2)}` }));
jest.mock('./calendar-sync.service', () => ({
  CalendarSyncService: class CalendarSyncService {},
}));
jest.mock('./calendar-notification.service', () => ({
  CalendarNotificationService: class CalendarNotificationService {},
}));

import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import type { NextFunction, Request, Response } from 'express';
import {
  DrizzleService,
  calendarEvents,
  meetingPrepReports,
  meetings,
  organizations,
  users,
} from '../database';
import { CommunicationServiceClient, ParticipantContextClient } from '../common';
import {
  MeetingBriefingService,
  MeetingPrepFactsService,
  MeetingPrepReportService,
} from '../briefing';
import { WebSocketService } from '../websocket/websocket.service';
import { ChatService } from '../chat/chat.service';
import { CalendarController } from './calendar.controller';
import { CalendarSyncService } from './calendar-sync.service';
import { CalendarNotificationService } from './calendar-notification.service';
import { MeetingPrepService } from './meeting-prep.service';
import { MeetingPrepInternalController } from './meeting-prep.internal.controller';

const runFlow = process.env.PREP_FLOW_DATABASE_URL ? describe : describe.skip;
const INTERNAL_KEY = 'flow-internal-key';
const MINUTE_MS = 60_000;

runFlow('pre-meeting prep flow (real database)', () => {
  const run = `flow${Date.now()}`;
  const ids = {
    org: `${run}-org`,
    owner: `${run}-owner`,
    other: `${run}-other`,
    event: `${run}-event`,
    meeting: `${run}-meeting`,
  };

  const ws = { emitMeetingPrepReady: jest.fn() };
  const comms = {
    pickDeliveryPlatform: jest.fn().mockResolvedValue('imessage'),
    sendDirectMessageToUser: jest.fn().mockResolvedValue({ delivered: true }),
  };
  const briefing = {
    generate: jest.fn().mockResolvedValue({
      mode: 'question',
      imessage: 'What do you most want out of the Acme renewal call?',
      note: '',
      subjects: [{ kind: 'company', label: 'Acme', domain: 'acme.com' }],
    }),
  };

  let app: INestApplication;
  let drizzle: DrizzleService;
  let meetingPrep: MeetingPrepService;
  let prepReports: MeetingPrepReportService;

  const asOwner = (req: request.Test) => req.set('x-test-user', ids.owner);
  const asOther = (req: request.Test) => req.set('x-test-user', ids.other);

  beforeAll(async () => {
    process.env.INTERNAL_SERVICE_KEY = INTERNAL_KEY;

    const moduleRef = await Test.createTestingModule({
      controllers: [CalendarController, MeetingPrepInternalController],
      providers: [
        DrizzleService,
        MeetingPrepReportService,
        MeetingPrepService,
        { provide: WebSocketService, useValue: ws },
        { provide: CommunicationServiceClient, useValue: comms },
        { provide: MeetingBriefingService, useValue: briefing },
        { provide: MeetingPrepFactsService, useValue: { build: jest.fn().mockResolvedValue({}) } },
        {
          provide: ParticipantContextClient,
          useValue: {
            upsertParticipants: jest.fn(),
            getRelationshipContext: jest.fn().mockResolvedValue(null),
          },
        },
        { provide: CalendarSyncService, useValue: {} },
        { provide: CalendarNotificationService, useValue: {} },
        { provide: ConfigService, useValue: { get: () => undefined } },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.use((req: Request, _res: Response, next: NextFunction) => {
      const userId = req.header('x-test-user');
      if (userId) {
        (req as Request & { user: unknown }).user = {
          id: userId,
          organizationId: ids.org,
          role: 'member',
          permissions: [],
        };
      }
      next();
    });
    await app.init();

    drizzle = moduleRef.get(DrizzleService);
    meetingPrep = moduleRef.get(MeetingPrepService);
    prepReports = moduleRef.get(MeetingPrepReportService);

    const now = Date.now();
    await drizzle.db.insert(organizations).values({ id: ids.org, name: 'Flow Org', slug: run });
    await drizzle.db.insert(users).values([
      { id: ids.owner, email: `${run}-owner@example.com` },
      { id: ids.other, email: `${run}-other@example.com` },
    ]);
    await drizzle.db.insert(calendarEvents).values({
      id: ids.event,
      organizationId: ids.org,
      userId: ids.owner,
      externalEventId: `${run}-google`,
      title: 'Acme renewal',
      startTime: new Date(now + 10 * MINUTE_MS),
      endTime: new Date(now + 70 * MINUTE_MS),
      attendees: ['ada@acme.com'],
    });
    await drizzle.db.insert(meetings).values({
      id: ids.meeting,
      organizationId: ids.org,
      externalId: ids.event,
      title: 'Acme renewal',
    });
  });

  afterAll(async () => {
    await drizzle?.db.delete(organizations).where(eq(organizations.id, ids.org));
    await app?.close();
  });

  const readRow = async () => {
    const [row] = await drizzle.db
      .select()
      .from(meetingPrepReports)
      .where(eq(meetingPrepReports.calendarEventId, ids.event));
    return row;
  };

  it('shows no report before anything is prepared', async () => {
    const res = await asOwner(request(app.getHttpServer()).get(`/calendar/events/${ids.event}/prep-report`));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ report: null });
  });

  it('rejects bad input and events the user does not own', async () => {
    const badBody = await asOwner(
      request(app.getHttpServer())
        .post(`/calendar/events/${ids.event}/prep-report`)
        .send({ regenerate: 'yes' }),
    );
    expect(badBody.status).toBe(400);

    const notOwner = await asOther(
      request(app.getHttpServer()).post(`/calendar/events/${ids.event}/prep-report`).send({}),
    );
    expect(notOwner.status).toBe(404);
  });

  it('prepares now: stores the report, links the meeting, announces it, sends no DM', async () => {
    const res = await asOwner(
      request(app.getHttpServer()).post(`/calendar/events/${ids.event}/prep-report`).send({}),
    );

    expect(res.status).toBe(201);
    expect(res.body.report).toMatchObject({
      calendarEventId: ids.event,
      meetingId: ids.meeting,
      mode: 'question',
      answer: null,
      answerSource: null,
    });
    expect(comms.sendDirectMessageToUser).not.toHaveBeenCalled();
    expect(ws.emitMeetingPrepReady).toHaveBeenLastCalledWith(ids.owner, {
      calendarEventId: ids.event,
      meetingId: ids.meeting,
    });
  });

  it('returns the stored report instead of regenerating, and rate-limits regenerate', async () => {
    const again = await asOwner(
      request(app.getHttpServer()).post(`/calendar/events/${ids.event}/prep-report`).send({}),
    );
    expect(again.status).toBe(201);
    expect(briefing.generate).toHaveBeenCalledTimes(1);

    const regenerate = await asOwner(
      request(app.getHttpServer())
        .post(`/calendar/events/${ids.event}/prep-report`)
        .send({ regenerate: true }),
    );
    expect(regenerate.status).toBe(429);
    expect(regenerate.body.message).toBe('Prep was just updated. Try again in a minute.');
  });

  it('cron delivery reuses the stored report and records the channel', async () => {
    const [event] = await drizzle.db
      .select()
      .from(calendarEvents)
      .where(eq(calendarEvents.id, ids.event));

    await meetingPrep.deliverBriefing(event);

    expect(briefing.generate).toHaveBeenCalledTimes(1);
    expect(comms.sendDirectMessageToUser).toHaveBeenCalledWith(
      { organizationId: ids.org, userId: ids.owner },
      {
        userId: ids.owner,
        text: 'What do you most want out of the Acme renewal call?',
        reason: 'meeting_prep',
      },
      'imessage',
    );
    const row = await readRow();
    expect(row.deliveredVia).toBe('imessage');
    expect(row.deliveredAt).toBeInstanceOf(Date);

    const view = await asOwner(
      request(app.getHttpServer()).get(`/calendar/events/${ids.event}/prep-report`),
    );
    expect(view.status).toBe(200);
    expect(view.body.report.deliveredVia).toBe('imessage');
    expect(view.body.report.deliveredAt).toEqual(row.deliveredAt?.toISOString());

    const [after] = await drizzle.db
      .select({ briefingSentAt: calendarEvents.briefingSentAt })
      .from(calendarEvents)
      .where(eq(calendarEvents.id, ids.event));
    expect(after.briefingSentAt).toBeInstanceOf(Date);
  });

  it('internal claim endpoint requires the service key and valid input', async () => {
    const noKey = await request(app.getHttpServer())
      .post('/internal/prep-reports/claim-answer')
      .send({});
    expect(noKey.status).toBe(401);

    const badBody = await request(app.getHttpServer())
      .post('/internal/prep-reports/claim-answer')
      .set('x-internal-service-key', INTERNAL_KEY)
      .send({ organizationId: ids.org, userId: ids.owner, text: 'x', channel: 'slack' });
    expect(badBody.status).toBe(400);
  });

  it('claims only a reply from the owner, after delivery, before the meeting ends', async () => {
    const claim = (userId: string, receivedAt: Date, previousInboundAt?: Date) =>
      request(app.getHttpServer())
        .post('/internal/prep-reports/claim-answer')
        .set('x-internal-service-key', INTERNAL_KEY)
        .send({
          organizationId: ids.org,
          userId,
          text: 'Agree on the pricing tier',
          receivedAt: receivedAt.toISOString(),
          previousInboundAt: previousInboundAt?.toISOString(),
          channel: 'imessage',
        });

    expect((await claim(ids.other, new Date())).body).toEqual({ claimed: false });
    expect((await claim(ids.owner, new Date(Date.now() - 60 * MINUTE_MS))).body).toEqual({
      claimed: false,
    });
    expect((await claim(ids.owner, new Date(Date.now() + 120 * MINUTE_MS))).body).toEqual({
      claimed: false,
    });

    // The user already texted something else after the question went out.
    expect((await claim(ids.owner, new Date(), new Date())).body).toEqual({ claimed: false });

    const claimed = await claim(ids.owner, new Date(), new Date(Date.now() - 60 * MINUTE_MS));
    expect(claimed.status).toBe(201);
    expect(claimed.body).toEqual({ claimed: true, meetingTitle: 'Acme renewal' });

    const row = await readRow();
    expect(row.answer).toBe('Agree on the pricing tier');
    expect(row.answerSource).toBe('imessage');

    expect((await claim(ids.owner, new Date())).body).toEqual({ claimed: false });
  });

  it('desktop answer replaces the claimed one; other users cannot answer or read it', async () => {
    const other = await asOther(
      request(app.getHttpServer())
        .put(`/calendar/events/${ids.event}/prep-report/answer`)
        .send({ answer: 'hijack' }),
    );
    expect(other.status).toBe(404);

    const empty = await asOwner(
      request(app.getHttpServer())
        .put(`/calendar/events/${ids.event}/prep-report/answer`)
        .send({ answer: '   ' }),
    );
    expect(empty.status).toBe(400);

    const saved = await asOwner(
      request(app.getHttpServer())
        .put(`/calendar/events/${ids.event}/prep-report/answer`)
        .send({ answer: 'Agree on pricing and a Q4 start date' }),
    );
    expect(saved.status).toBe(200);
    expect(saved.body.report).toMatchObject({
      answer: 'Agree on pricing and a Q4 start date',
      answerSource: 'desktop',
    });

    const otherRead = await asOther(
      request(app.getHttpServer()).get(`/calendar/events/${ids.event}/prep-report`),
    );
    expect(otherRead.body).toEqual({ report: null });
  });

  it("feeds the owner's goal, and only the owner's, into meeting chat context", async () => {
    const chat = Object.create(ChatService.prototype) as {
      prepReports: MeetingPrepReportService;
      logger: { warn: jest.Mock };
      buildPrepGoalPromptSection: ChatService['buildPrepGoalPromptSection'];
    };
    chat.prepReports = prepReports;
    chat.logger = { warn: jest.fn() };
    const context = (userId: string) => ({
      userId,
      userName: null,
      userEmail: '',
      organizationId: ids.org,
      organizationName: null,
    });

    const ownerSection = await chat.buildPrepGoalPromptSection(
      context(ids.owner),
      ids.meeting,
      'flow',
    );
    expect(ownerSection).toContain('"answer":"Agree on pricing and a Q4 start date"');

    await expect(
      chat.buildPrepGoalPromptSection(context(ids.other), ids.meeting, 'flow'),
    ).resolves.toBeNull();
  });

  it('refuses to prepare a meeting that already ended', async () => {
    await drizzle.db
      .update(calendarEvents)
      .set({ endTime: new Date(Date.now() - MINUTE_MS) })
      .where(eq(calendarEvents.id, ids.event));

    const res = await asOwner(
      request(app.getHttpServer())
        .post(`/calendar/events/${ids.event}/prep-report`)
        .send({ regenerate: true }),
    );
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('This meeting has already ended.');
  });
});
