import { randomBytes } from 'node:crypto';
import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { chromium, type Browser, type Page } from 'playwright-core';
import { DrizzleService } from '../database';
import { agentJobs } from '../database/schema/agent-jobs';
import { agentSandboxes, type AgentSandboxRecord } from '../database/schema/agent-sandboxes';
import { RedisService } from '../redis';
import { ACTIVE_JOB_STATUSES } from '../agent-jobs/agent-jobs.types';
import { AgentJobsStore } from '../agent-jobs/agent-jobs.store';
import { BoatClient, BoatError } from './boat.client';
import {
  collectPageInBrowser,
  ELEMENT_LIMIT,
  formatSnapshot,
  isRiskyElement,
  isSearchField,
  PAGE_TEXT_LIMIT,
  siteDomains,
  type PageElement,
  type PageSnapshot,
} from './page-snapshot';
import {
  CDP_PROXY_PORT,
  CDP_SECRET_PATH,
  CHROME_CLOSED_CHECK,
  VM_IMAGE_VERSION,
  VM_SETUP_SCRIPT,
} from './vm-setup';

/** What the desktop shows under Settings → Cloud browser. */
export interface CloudBrowserStatus {
  available: boolean;
  /** none: never set up. starting/open/saving: a Connect sites session. */
  state: 'none' | 'starting' | 'open' | 'saving' | 'ready' | 'failed';
  sites: string[];
  savedAt: string | null;
  error: string | null;
  /** While `open`: the stream to sign in through (secret, about 10 minutes). */
  desktopUrl?: string;
}

/** How the job's tools reach its browser; kept in Redis so any process can. */
interface VmAccess {
  sandboxId: string;
  base: string;
  cookie: string;
  secret: string;
  createdAt: number;
}

interface LiveBrowser {
  browser: Browser;
  page: Page;
  /** Refs from the last snapshot, for risk checks before a click. */
  elements: Map<number, PageElement>;
  idleTimer: NodeJS.Timeout | null;
}

interface ConnectPhase {
  phase: 'starting' | 'open' | 'saving';
  sandboxId?: string;
  at: number;
}

export type CloudClickOutcome =
  | { kind: 'done'; page: string }
  | { kind: 'needs_approval'; url: string; ref: number; label: string }
  | { kind: 'error'; code: string; message: string };

const PREFIX = process.env.BOAT_NAME_PREFIX ?? 'cb';
const BASE_SNAPSHOT = `${PREFIX}-browser-base-v${VM_IMAGE_VERSION}`;
const JOB_TTL_SECONDS = 30 * 60;
const CONNECT_TTL_SECONDS = 60 * 60;
const BUILD_TTL_SECONDS = 60 * 60;
/** boat's trial allows two machines at once; jobs past that wait for a slot. */
export const MAX_JOB_BROWSERS_PER_USER = 2;
const ACCESS_TTL_SECONDS = 2 * 60 * 60;
/** A Connect sites session left half done (process restart) is given up. */
const STALE_PHASE_MS = 20 * 60_000;
const LIVE_IDLE_MS = 5 * 60_000;
const CHROME_START_TIMEOUT_MS = 45_000;

const accessKey = (jobId: string) => `cloud-browser:job:${jobId}`;
const connectKey = (userId: string) => `cloud-browser:connect:${userId}`;
const approvedKey = (jobId: string) => `cloud-browser:approved:${jobId}`;
const BASE_LOCK_KEY = `cloud-browser:base-build:${BASE_SNAPSHOT}`;

/** boat names: lowercase letters, digits and dashes. */
export function boatSlug(value: string, max = 40): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max);
}

export const jobSandboxName = (jobId: string) => `${PREFIX}j-${boatSlug(jobId)}`;
const connectSandboxName = (userId: string) => `${PREFIX}c-${boatSlug(userId)}`;
const userSnapshotName = (userId: string) =>
  `${PREFIX}-${boatSlug(userId)}-${Date.now().toString(36)}`;

/** Fields a job must never type into. */
const SENSITIVE_LABEL =
  /\b(password|passcode|card number|credit card|cvv|cvc|security code|ssn|social security|iban|routing number|account number|one-time code|otp)\b/i;

/**
 * The cloud browser: a Chrome on a boat VM that background jobs drive.
 *
 * - Connect sites: the user signs in to sites on a VM through boat's desktop
 *   stream; Done closes Chrome cleanly (that's what writes cookies) and saves
 *   the VM as their named snapshot.
 * - Each job that needs the web starts a short-lived copy of that snapshot
 *   (or of the shared base image) and drives its Chrome over CDP.
 * - Copies are deleted when the job ends; a cron sweeps any left behind.
 */
@Injectable()
export class AgentSandboxService implements OnModuleDestroy {
  private readonly logger = new Logger(AgentSandboxService.name);
  private readonly live = new Map<string, LiveBrowser>();
  private readonly opening = new Map<string, Promise<LiveBrowser>>();
  private baseBuild: Promise<string> | null = null;

  constructor(
    private readonly boat: BoatClient,
    private readonly drizzle: DrizzleService,
    private readonly redis: RedisService,
    private readonly jobs: AgentJobsStore,
  ) {}

  isAvailable(): boolean {
    return this.boat.isAvailable() && this.redis.isAvailable();
  }

  async onModuleDestroy(): Promise<void> {
    for (const jobId of [...this.live.keys()]) await this.disconnect(jobId);
  }

  // -------------------------------------------------------------------------
  // Connect sites

  async getStatus(userId: string): Promise<CloudBrowserStatus> {
    const row = await this.getRow(userId);
    const phase = await this.getPhase(userId);
    const base: CloudBrowserStatus = {
      available: this.isAvailable(),
      state: row?.snapshotName ? 'ready' : row?.status === 'failed' ? 'failed' : 'none',
      sites: row?.sites ?? [],
      savedAt: row?.snapshotSavedAt?.toISOString() ?? null,
      error: row?.error ?? null,
    };
    if (!phase) return base;
    if (phase.phase !== 'open' || !phase.sandboxId) return { ...base, state: phase.phase };
    const desktopUrl = await this.boat.desktopUrl(phase.sandboxId).catch((error: unknown) => {
      this.logger.warn(`No desktop URL for ${phase.sandboxId}: ${String(error)}`);
      return undefined;
    });
    return { ...base, state: 'open', ...(desktopUrl ? { desktopUrl } : {}) };
  }

  /**
   * Starts a Connect sites session: a VM from the user's snapshot (or the base
   * image) with Chrome on screen. Answers at once; poll getStatus for `open`.
   */
  async startConnect(user: { id: string; organizationId: string }): Promise<CloudBrowserStatus> {
    this.assertAvailable();
    const phase = await this.getPhase(user.id);
    if (phase) return this.getStatus(user.id);

    await this.drizzle.db
      .insert(agentSandboxes)
      .values({ userId: user.id, organizationId: user.organizationId, status: 'connecting' })
      .onConflictDoUpdate({
        target: agentSandboxes.userId,
        set: { status: 'connecting', error: null },
      });
    await this.setPhase(user.id, { phase: 'starting', at: Date.now() });

    void this.openConnectVm(user.id).catch(async (error: unknown) => {
      this.logger.error(`Connect sites failed to start for ${user.id}: ${String(error)}`);
      await this.endConnect(user.id, `Couldn't start the cloud browser. Try again.`);
    });
    return this.getStatus(user.id);
  }

  /** Done: saves the logins into the user's snapshot. Poll getStatus for `ready`. */
  async finishConnect(userId: string): Promise<CloudBrowserStatus> {
    this.assertAvailable();
    const phase = await this.getPhase(userId);
    if (phase?.phase !== 'open' || !phase.sandboxId) return this.getStatus(userId);
    const sandboxId = phase.sandboxId;
    await this.setPhase(userId, { phase: 'saving', sandboxId, at: Date.now() });

    void this.saveConnectVm(userId, sandboxId).catch(async (error: unknown) => {
      this.logger.error(`Saving cloud browser failed for ${userId}: ${String(error)}`);
      await this.endConnect(userId, `Couldn't save your sign-ins. Try again.`);
    });
    return this.getStatus(userId);
  }

  async cancelConnect(userId: string): Promise<CloudBrowserStatus> {
    await this.endConnect(userId, null);
    return this.getStatus(userId);
  }

  /** Deletes the saved logins and anything still running for them. */
  async forget(userId: string): Promise<CloudBrowserStatus> {
    const row = await this.getRow(userId);
    await this.endConnect(userId, null);
    if (row?.snapshotName) await this.boat.deleteNamedSnapshot(row.snapshotName);
    await this.drizzle.db.delete(agentSandboxes).where(eq(agentSandboxes.userId, userId));
    return this.getStatus(userId);
  }

  private async openConnectVm(userId: string): Promise<void> {
    const row = await this.getRow(userId);
    const from = row?.snapshotName ?? (await this.ensureBaseImage());
    const sandbox = await this.boat.create({
      name: connectSandboxName(userId),
      from,
      ttlSeconds: CONNECT_TTL_SECONDS,
    });
    await this.drizzle.db
      .update(agentSandboxes)
      .set({ connectSandboxId: sandbox.id })
      .where(eq(agentSandboxes.userId, userId));
    // Cancelled while it was being created.
    if (!(await this.getPhase(userId))) {
      await this.boat.delete(sandbox.id);
      return;
    }
    await this.boat.waitUntil(sandbox.id, 'ready');
    await this.boat.desktopUrl(sandbox.id, 60_000);
    if (!(await this.getPhase(userId))) {
      await this.boat.delete(sandbox.id);
      return;
    }
    await this.setPhase(userId, { phase: 'open', sandboxId: sandbox.id, at: Date.now() });
  }

  private async saveConnectVm(userId: string, sandboxId: string): Promise<void> {
    const row = await this.getRow(userId);
    let sites = row?.sites ?? [];
    try {
      const access = await this.grantAccess(sandboxId);
      const browser = await this.connectBrowser(access);
      const cookies = await browser.contexts()[0]?.cookies();
      sites = loginSites(cookies ?? []);
      // A clean close is what writes the cookies to disk.
      const cdp = await browser.newBrowserCDPSession();
      await cdp.send('Browser.close').catch(() => undefined);
      await browser.close().catch(() => undefined);
    } catch (error) {
      // The user closed Chrome themselves: the cookies are already on disk.
      this.logger.warn(`Could not reach Chrome to close it (${sandboxId}): ${String(error)}`);
    }
    const closed = await this.boat.command(sandboxId, CHROME_CLOSED_CHECK, 45);
    if (closed.exitCode !== 0) throw new Error('Chrome did not close');
    await this.boat.command(sandboxId, `rm -f ${CDP_SECRET_PATH}`, 15).catch(() => undefined);

    await this.boat.stop(sandboxId);
    await this.boat.waitUntil(sandboxId, 'stopped', 180_000);
    const name = userSnapshotName(userId);
    await this.boat.saveNamedSnapshot(sandboxId, name);
    await this.boat.waitForSnapshot(name);

    const previous = row?.snapshotName;
    await this.drizzle.db
      .update(agentSandboxes)
      .set({
        status: 'ready',
        snapshotName: name,
        snapshotSavedAt: new Date(),
        sites,
        imageVersion: VM_IMAGE_VERSION,
        connectSandboxId: null,
        error: null,
      })
      .where(eq(agentSandboxes.userId, userId));
    await this.redis.del(connectKey(userId));
    await this.boat.delete(sandboxId).catch(() => undefined);
    if (previous && previous !== name) {
      await this.boat.deleteNamedSnapshot(previous).catch(() => undefined);
    }
    this.logger.log(`Saved cloud browser for ${userId} (${sites.length} sites)`);
  }

  /** Ends a Connect sites session; the saved snapshot, if any, stays. */
  private async endConnect(userId: string, error: string | null): Promise<void> {
    const row = await this.getRow(userId);
    const phase = await this.getPhase(userId);
    await this.redis.del(connectKey(userId));
    const sandboxId = phase?.sandboxId ?? row?.connectSandboxId;
    if (sandboxId) await this.boat.delete(sandboxId).catch(() => undefined);
    if (!row) return;
    await this.drizzle.db
      .update(agentSandboxes)
      .set({
        status: row.snapshotName ? 'ready' : 'failed',
        connectSandboxId: null,
        error,
      })
      .where(eq(agentSandboxes.userId, userId));
  }

  // -------------------------------------------------------------------------
  // Base image

  /**
   * The shared image every cloud browser starts from: Chrome and the DevTools
   * proxy set up, no logins. Built once per VM_IMAGE_VERSION.
   */
  async ensureBaseImage(): Promise<string> {
    const existing = await this.boat.getNamedSnapshot(BASE_SNAPSHOT);
    if (existing?.status === 'ready') return BASE_SNAPSHOT;
    if (existing?.status === 'saving') {
      await this.boat.waitForSnapshot(BASE_SNAPSHOT);
      return BASE_SNAPSHOT;
    }
    this.baseBuild ??= this.buildBaseImage().finally(() => {
      this.baseBuild = null;
    });
    return this.baseBuild;
  }

  private async buildBaseImage(): Promise<string> {
    const locked = await this.redis.setIfNotExists(BASE_LOCK_KEY, '1', 20 * 60);
    if (!locked) {
      // Another process is building it.
      const deadline = Date.now() + 20 * 60_000;
      while (Date.now() < deadline) {
        const snapshot = await this.boat.getNamedSnapshot(BASE_SNAPSHOT);
        if (snapshot?.status === 'ready') return BASE_SNAPSHOT;
        await new Promise((resolve) => setTimeout(resolve, 5_000));
      }
      throw new Error('The cloud browser image is still being built');
    }

    this.logger.log(`Building cloud browser image ${BASE_SNAPSHOT}`);
    const sandbox = await this.boat.create({
      name: `${PREFIX}b-v${VM_IMAGE_VERSION}-${Date.now().toString(36)}`,
      ttlSeconds: BUILD_TTL_SECONDS,
    });
    try {
      await this.boat.waitUntil(sandbox.id, 'ready');
      await this.boat.writeFile(sandbox.id, '/tmp/collabute-setup.sh', VM_SETUP_SCRIPT);
      const setup = await this.boat.command(sandbox.id, 'bash /tmp/collabute-setup.sh', 600);
      if (setup.exitCode !== 0 || !setup.stdout.includes('setup-done')) {
        throw new Error(`Setup failed: ${setup.stderr.slice(-500)}`);
      }
      // A fresh profile has nothing to flush; let every copy start clean.
      await this.boat.command(
        sandbox.id,
        'sudo systemctl stop collabute-chrome.service; rm -f /tmp/collabute-setup.sh',
        60,
      );
      await this.boat.stop(sandbox.id);
      await this.boat.waitUntil(sandbox.id, 'stopped', 180_000);
      await this.boat.saveNamedSnapshot(sandbox.id, BASE_SNAPSHOT);
      await this.boat.waitForSnapshot(BASE_SNAPSHOT);
      this.logger.log(`Cloud browser image ${BASE_SNAPSHOT} is ready`);
      return BASE_SNAPSHOT;
    } finally {
      await this.boat.delete(sandbox.id).catch(() => undefined);
      await this.redis.del(BASE_LOCK_KEY);
    }
  }

  // -------------------------------------------------------------------------
  // Jobs

  /** Sites the user saved logins for, for the job's prompt. */
  async signedInSites(userId: string): Promise<string[]> {
    return (await this.getRow(userId))?.sites ?? [];
  }

  async open(
    job: { jobId: string; userId: string },
    url: string,
  ): Promise<{ ok: true; page: string } | { ok: false; code: string; message: string }> {
    const live = await this.liveFor(job);
    try {
      await live.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    } catch (error) {
      return { ok: false, code: 'NAVIGATION_FAILED', message: errorText(error) };
    }
    return { ok: true, page: await this.readPage(live) };
  }

  async snapshot(job: { jobId: string; userId: string }): Promise<string> {
    return this.readPage(await this.liveFor(job));
  }

  async scroll(job: { jobId: string; userId: string }, direction: 'up' | 'down'): Promise<string> {
    const live = await this.liveFor(job);
    await live.page.mouse.wheel(0, direction === 'down' ? 800 : -800);
    await live.page.waitForTimeout(400);
    return this.readPage(live);
  }

  async back(job: { jobId: string; userId: string }): Promise<string> {
    const live = await this.liveFor(job);
    await live.page.goBack({ waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => null);
    return this.readPage(live);
  }

  async click(job: { jobId: string; userId: string }, ref: number): Promise<CloudClickOutcome> {
    const live = await this.liveFor(job);
    const element = live.elements.get(ref);
    if (!element) {
      return { kind: 'error', code: 'REF_NOT_FOUND', message: 'Read the page again; refs change.' };
    }
    const url = live.page.url();
    if (isRiskyElement(element) && !(await this.takeApproval(job.jobId, url, element.label))) {
      return { kind: 'needs_approval', url, ref, label: element.label || element.tag };
    }
    return this.clickRef(live, ref);
  }

  async type(
    job: { jobId: string; userId: string },
    ref: number,
    text: string,
    submit: boolean,
  ): Promise<
    { ok: true; page: string; note?: string } | { ok: false; code: string; message: string }
  > {
    const live = await this.liveFor(job);
    const element = live.elements.get(ref);
    if (!element) {
      return { ok: false, code: 'REF_NOT_FOUND', message: 'Read the page again; refs change.' };
    }
    if (element.type === 'password' || SENSITIVE_LABEL.test(element.label)) {
      return {
        ok: false,
        code: 'SENSITIVE_FIELD',
        message: 'Passwords, codes and payment details are for the user to enter.',
      };
    }
    const locator = live.page.locator(`[data-cb-ref="${ref}"]`).first();
    try {
      await locator.fill(text, { timeout: 10_000 });
    } catch (error) {
      return { ok: false, code: 'TYPE_FAILED', message: errorText(error) };
    }
    if (!submit) return { ok: true, page: await this.readPage(live) };
    if (!isSearchField(element)) {
      return {
        ok: true,
        page: await this.readPage(live),
        note: "Typed it, but didn't press Enter: only searches submit that way. Click the form's button to send it.",
      };
    }
    await locator.press('Enter').catch(() => undefined);
    await settle(live.page);
    return { ok: true, page: await this.readPage(live) };
  }

  /**
   * Runs a click the user approved. The job's browser may be gone by then
   * (copies live 30 minutes); the approval is kept so the agent can redo it.
   */
  async confirmClick(payload: {
    jobId: string;
    userId: string;
    url: string;
    ref: number;
    label: string;
  }): Promise<Record<string, unknown>> {
    const access = await this.redis.getJSON<VmAccess>(accessKey(payload.jobId));
    const live = access
      ? await this.liveFor({ jobId: payload.jobId, userId: payload.userId }).catch(() => null)
      : null;
    if (live && live.page.url() === payload.url) {
      // Read it again: refs are per snapshot and this may be another process.
      await this.readPage(live);
      const matches = [...live.elements.values()].filter((el) => el.label === payload.label);
      const outcome = matches.length === 1 ? await this.clickRef(live, matches[0].ref) : null;
      if (outcome?.kind === 'done') {
        return {
          type: 'cloud_browser_executed',
          success: true,
          message: `Clicked "${payload.label}"`,
          untrustedPageContent: outcome.page,
        };
      }
    }
    await this.rememberApproval(payload.jobId, payload.url, payload.label);
    return {
      type: 'cloud_browser_executed',
      success: false,
      message: `The page changed while waiting, so "${payload.label}" wasn't clicked yet. Open ${payload.url} again and click it; the user already approved it.`,
    };
  }

  /** The live view of a job's browser, if it has one. */
  async watchUrl(jobId: string): Promise<string | null> {
    const access = await this.redis.getJSON<VmAccess>(accessKey(jobId));
    if (!access) return null;
    return this.boat.desktopUrl(access.sandboxId).catch(() => null);
  }

  /** Deletes the job's VM and records how long it ran. */
  async closeForJob(jobId: string): Promise<void> {
    await this.disconnect(jobId);
    const access = await this.redis.getJSON<VmAccess>(accessKey(jobId));
    await this.redis.del(accessKey(jobId));
    await this.redis.del(approvedKey(jobId));
    const job = await this.jobs.get(jobId);
    const sandboxId = access?.sandboxId ?? job?.sandboxId;
    if (!sandboxId) return;
    await this.boat.delete(sandboxId).catch((error: unknown) => {
      this.logger.warn(`Could not delete job VM ${sandboxId}: ${String(error)}`);
    });
    if (!job) return;
    const seconds = access ? Math.round((Date.now() - access.createdAt) / 1000) : 0;
    await this.jobs.update(jobId, {
      sandboxId: null,
      usage: { ...job.usage, vmSeconds: (job.usage?.vmSeconds ?? 0) + seconds },
    });
  }

  /**
   * Deletes VMs left behind: job copies past their job, Connect sites
   * sessions nobody finished, image builds that died.
   */
  async sweep(): Promise<{ deleted: number }> {
    if (!this.boat.isAvailable()) return { deleted: 0 };
    const now = Date.now();
    let deleted = 0;
    for (const sandbox of await this.boat.list()) {
      const name = sandbox.name ?? '';
      const age = sandbox.createdAt ? now - Date.parse(sandbox.createdAt) : 0;
      if (name.startsWith(`${PREFIX}j-`) && age > 40 * 60_000) {
        const [job] = await this.drizzle.db
          .select({ id: agentJobs.id })
          .from(agentJobs)
          .where(eq(agentJobs.sandboxId, sandbox.id))
          .limit(1);
        if (job) await this.closeForJob(job.id);
        else await this.boat.delete(sandbox.id).catch(() => undefined);
        deleted += 1;
      } else if (name.startsWith(`${PREFIX}c-`) && age > (CONNECT_TTL_SECONDS + 10 * 60) * 1000) {
        const [row] = await this.drizzle.db
          .select({ userId: agentSandboxes.userId })
          .from(agentSandboxes)
          .where(eq(agentSandboxes.connectSandboxId, sandbox.id))
          .limit(1);
        if (row) await this.endConnect(row.userId, null);
        else await this.boat.delete(sandbox.id).catch(() => undefined);
        deleted += 1;
      } else if (name.startsWith(`${PREFIX}b-`) && age > (BUILD_TTL_SECONDS + 10 * 60) * 1000) {
        await this.boat.delete(sandbox.id).catch(() => undefined);
        deleted += 1;
      }
    }
    return { deleted };
  }

  // -------------------------------------------------------------------------
  // Internals

  private async liveFor(job: { jobId: string; userId: string }): Promise<LiveBrowser> {
    const existing = this.live.get(job.jobId);
    if (existing?.browser.isConnected()) {
      this.touch(job.jobId, existing);
      return existing;
    }
    const pending = this.opening.get(job.jobId);
    if (pending) return pending;
    const opening = this.connectJob(job).finally(() => this.opening.delete(job.jobId));
    this.opening.set(job.jobId, opening);
    return opening;
  }

  private async connectJob(job: { jobId: string; userId: string }): Promise<LiveBrowser> {
    let access = await this.redis.getJSON<VmAccess>(accessKey(job.jobId));
    let browser: Browser | null = null;
    if (access) {
      browser = await this.connectBrowser(access).catch((error: unknown) => {
        this.logger.warn(`Job ${job.jobId} lost its VM, starting another: ${String(error)}`);
        return null;
      });
      if (!browser) {
        await this.boat.delete(access.sandboxId).catch(() => undefined);
        await this.redis.del(accessKey(job.jobId));
      }
    }
    if (!browser) {
      access = await this.startJobVm(job);
      browser = await this.connectBrowser(access);
    }

    const context = browser.contexts()[0] ?? (await browser.newContext());
    const pages = context.pages().filter((page) => page.url().startsWith('http'));
    const page = pages.at(-1) ?? context.pages()[0] ?? (await context.newPage());
    const live: LiveBrowser = { browser, page, elements: new Map(), idleTimer: null };
    // Links that open a new tab: follow them there.
    context.on('page', (opened) => {
      live.page = opened;
    });
    browser.on('disconnected', () => {
      if (this.live.get(job.jobId) === live) this.live.delete(job.jobId);
    });
    this.live.set(job.jobId, live);
    this.touch(job.jobId, live);
    return live;
  }

  private async startJobVm(job: { jobId: string; userId: string }): Promise<VmAccess> {
    const running = await this.drizzle.db
      .select({ id: agentJobs.id })
      .from(agentJobs)
      .where(
        and(
          eq(agentJobs.userId, job.userId),
          isNotNull(agentJobs.sandboxId),
          inArray(agentJobs.status, [...ACTIVE_JOB_STATUSES]),
        ),
      );
    if (running.filter((row) => row.id !== job.jobId).length >= MAX_JOB_BROWSERS_PER_USER) {
      throw new CloudBrowserBusyError();
    }
    const row = await this.getRow(job.userId);
    const from = row?.snapshotName ?? (await this.ensureBaseImage());
    const sandbox = await this.boat.create({
      name: jobSandboxName(job.jobId),
      from,
      ttlSeconds: JOB_TTL_SECONDS,
      idempotencyKey: `${PREFIX}-job-${job.jobId}-${Date.now().toString(36)}`,
      // Nothing in a job's copy is ever saved back.
      snapshots: false,
    });
    await this.jobs.update(job.jobId, { sandboxId: sandbox.id, executor: 'boat' });
    try {
      await this.boat.waitUntil(sandbox.id, 'ready');
      const access = await this.grantAccess(sandbox.id);
      await this.redis.setJSON(accessKey(job.jobId), access, ACCESS_TTL_SECONDS);
      return access;
    } catch (error) {
      await this.boat.delete(sandbox.id).catch(() => undefined);
      await this.jobs.update(job.jobId, { sandboxId: null }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Gives the VM a fresh DevTools secret and trades boat's port token for its
   * cookie. Retries while Chrome is still starting.
   */
  private async grantAccess(sandboxId: string): Promise<VmAccess> {
    const secret = randomBytes(24).toString('hex');
    await this.boat.writeFile(sandboxId, CDP_SECRET_PATH, secret);
    const hosted = new URL(await this.boat.hostPort(sandboxId, CDP_PROXY_PORT));
    const token = hosted.searchParams.get('_token') ?? '';
    const base = `${hosted.origin}${hosted.pathname.replace(/\/$/, '')}`;
    const first = await fetch(
      `${base}/json/version?_token=${encodeURIComponent(token)}&cdp_secret=${secret}`,
      { redirect: 'manual', signal: AbortSignal.timeout(15_000) },
    );
    const cookie = (first.headers.get('set-cookie') ?? '').split(';')[0];
    if (!cookie) throw new Error(`boat gave no port cookie (HTTP ${first.status})`);
    const access = { sandboxId, base, cookie, secret, createdAt: Date.now() };
    await this.waitForChrome(access);
    return access;
  }

  private async waitForChrome(access: VmAccess): Promise<{ webSocketDebuggerUrl: string }> {
    const deadline = Date.now() + CHROME_START_TIMEOUT_MS;
    for (;;) {
      const response = await fetch(`${access.base}/json/version?cdp_secret=${access.secret}`, {
        headers: { cookie: access.cookie },
        signal: AbortSignal.timeout(10_000),
      }).catch(() => null);
      if (response?.ok) return (await response.json()) as { webSocketDebuggerUrl: string };
      if (Date.now() > deadline) {
        throw new Error(`Chrome did not start (HTTP ${response?.status ?? 'error'})`);
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }

  private async connectBrowser(access: VmAccess): Promise<Browser> {
    const version = await this.waitForChrome(access);
    const path = new URL(version.webSocketDebuggerUrl).pathname;
    const ws = `${access.base.replace(/^http/, 'ws')}${path}?cdp_secret=${access.secret}`;
    return chromium.connectOverCDP(ws, { headers: { cookie: access.cookie }, timeout: 20_000 });
  }

  private async readPage(live: LiveBrowser): Promise<string> {
    await settle(live.page);
    const collected = await live.page
      .evaluate(collectPageInBrowser, { text: PAGE_TEXT_LIMIT, elements: ELEMENT_LIMIT })
      .catch(() => ({ text: '', elements: [] as PageElement[] }));
    live.elements = new Map(collected.elements.map((element) => [element.ref, element]));
    const snapshot: PageSnapshot = {
      url: live.page.url(),
      title: await live.page.title().catch(() => ''),
      ...collected,
    };
    return formatSnapshot(snapshot);
  }

  private async clickRef(live: LiveBrowser, ref: number): Promise<CloudClickOutcome> {
    try {
      await live.page.locator(`[data-cb-ref="${ref}"]`).first().click({ timeout: 10_000 });
    } catch (error) {
      return { kind: 'error', code: 'CLICK_FAILED', message: errorText(error) };
    }
    await live.page.waitForTimeout(300);
    return { kind: 'done', page: await this.readPage(live) };
  }

  private async rememberApproval(jobId: string, url: string, label: string): Promise<void> {
    const list = (await this.redis.getJSON<string[]>(approvedKey(jobId))) ?? [];
    list.push(approvalKey(url, label));
    await this.redis.setJSON(approvedKey(jobId), list.slice(-20), ACCESS_TTL_SECONDS);
  }

  /** Uses up an approval given while the page was gone, if this is that click. */
  private async takeApproval(jobId: string, url: string, label: string): Promise<boolean> {
    const list = (await this.redis.getJSON<string[]>(approvedKey(jobId))) ?? [];
    const index = list.indexOf(approvalKey(url, label));
    if (index < 0) return false;
    list.splice(index, 1);
    await this.redis.setJSON(approvedKey(jobId), list, ACCESS_TTL_SECONDS);
    return true;
  }

  private touch(jobId: string, live: LiveBrowser): void {
    if (live.idleTimer) clearTimeout(live.idleTimer);
    live.idleTimer = setTimeout(() => void this.disconnect(jobId), LIVE_IDLE_MS);
    live.idleTimer.unref?.();
  }

  /** Drops this process's connection; the VM keeps running. */
  private async disconnect(jobId: string): Promise<void> {
    const live = this.live.get(jobId);
    if (!live) return;
    this.live.delete(jobId);
    if (live.idleTimer) clearTimeout(live.idleTimer);
    await live.browser.close().catch(() => undefined);
  }

  private async getRow(userId: string): Promise<AgentSandboxRecord | null> {
    const [row] = await this.drizzle.db
      .select()
      .from(agentSandboxes)
      .where(eq(agentSandboxes.userId, userId))
      .limit(1);
    return row ?? null;
  }

  private async getPhase(userId: string): Promise<ConnectPhase | null> {
    const phase = await this.redis.getJSON<ConnectPhase>(connectKey(userId));
    if (!phase) return null;
    if (phase.phase !== 'open' && Date.now() - phase.at > STALE_PHASE_MS) {
      await this.endConnect(userId, 'That took too long. Try again.');
      return null;
    }
    return phase;
  }

  private async setPhase(userId: string, phase: ConnectPhase): Promise<void> {
    await this.redis.setJSON(connectKey(userId), phase, CONNECT_TTL_SECONDS + 600);
  }

  private assertAvailable(): void {
    if (!this.isAvailable()) throw new BoatError('Cloud browser is not available', 503);
  }
}

export class CloudBrowserBusyError extends Error {
  constructor() {
    super(
      `Two of your jobs are already using the cloud browser. This one can carry on when one finishes.`,
    );
  }
}

/** Waits for the page to load and briefly for the network to go quiet. */
async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => undefined);
  await page.waitForLoadState('networkidle', { timeout: 2_500 }).catch(() => undefined);
}

function approvalKey(url: string, label: string): string {
  let origin = url;
  try {
    const parsed = new URL(url);
    origin = `${parsed.origin}${parsed.pathname}`;
  } catch {
    // Keep the raw URL.
  }
  return `${origin}|${label.toLowerCase()}`;
}

/** Trackers and ad networks set cookies on every site; they aren't logins. */
const TRACKER_DOMAINS = new Set([
  'doubleclick.net',
  'google-analytics.com',
  'googletagmanager.com',
  'googlesyndication.com',
  'googleadservices.com',
  'facebook.net',
  'clarity.ms',
  'hotjar.com',
  'segment.io',
  'segment.com',
  'mixpanel.com',
  'amplitude.com',
  'hs-analytics.net',
  'adnxs.com',
  'criteo.com',
  'quantserve.com',
  'scorecardresearch.com',
  'demdex.net',
  'everesttech.net',
]);

/**
 * Sites that look signed in: ones with an httpOnly cookie (session cookies
 * are; analytics cookies set from scripts aren't), minus trackers.
 */
export function loginSites(cookies: Array<{ domain: string; httpOnly: boolean }>): string[] {
  const domains = cookies.filter((cookie) => cookie.httpOnly).map((cookie) => cookie.domain);
  return siteDomains(domains).filter((site) => !TRACKER_DOMAINS.has(site));
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split('\n')[0].slice(0, 300);
}
