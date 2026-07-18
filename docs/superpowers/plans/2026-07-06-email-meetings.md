# Email Notifications — Meetings Phase Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Wire real email content for the 4 meeting-related events in the design spec (transcript ready, meeting completed, meeting starting soon, action item detected), fixing two currently-broken/misused notification call sites and adding two entirely new ones.

**Architecture:** This phase spans two repos. `collabute-gateway` (Tasks 1-4) adds 2 new `UserNotificationType` enum values and 3 new React Email templates registered in the existing `EMAIL_TEMPLATES` map (built in the Foundation phase) — no changes to the send pipeline itself. `collabute-meeting-service` (Tasks 5-8) fixes/adds the 4 call sites in `meeting-processor.workflow.ts` and `calendar-notification.service.ts` that produce `inboxClient.createNotification()` calls, which flow through gateway's existing `POST /api/inbox/internal/create` endpoint unchanged.

**Discovery (why this isn't a template-only phase):** Investigation found the current state is messier than "just add a template":
- Transcript ready **already has a correctly-shaped call site**, but its `actionUrl` (`/meetings/${meetingId}`) is a bare relative path — confirmed non-functional both in email (resolves against the mail client's own origin) and in the desktop app itself (`inbox-dropdown.tsx` just `console.log`s it, no real navigation). This phase fixes it for email by switching to the meeting's public share link; the desktop in-app click-through gap is a separate, pre-existing frontend routing issue and stays out of scope.
- **Meeting completed produces zero notifications today** — only a WebSocket event fires. Net-new call site.
- **Meeting starting-soon reminders exist but reuse the `MEETING_COMPLETED` type** (semantically backwards) and omit `category` entirely — real bug, not a template gap.
- **Action item detection produces zero notifications today** — only DB persistence. Net-new, batched call site (one email per meeting listing all newly-detected actions, not one per action).
- Per user decision: the starting-soon reminder email has **no CTA button** (informational only — no share link exists yet since the meeting hasn't happened), and this phase does **not** touch the desktop app's in-app click-through routing (email-only fix for `actionUrl`).

## Global Constraints

- Test files MUST be named `*.spec.ts` (both repos use the same jest convention as gateway; confirm `testRegex` in `collabute-meeting-service/package.json` before writing meeting-service tests — if it differs from `.*\.spec\.ts$`, the first meeting-service task must confirm and follow whatever this repo's actual convention is).
- **Deploy-ordering constraint**: gateway's `createNotificationSchema` (`src/product/inbox/inbox.types.ts:52-59`) is a hardcoded Zod `z.enum([...])` list — it must accept the 2 new type values (`MEETING_STARTING_SOON`, `ACTION_ITEM_DETECTED`) BEFORE meeting-service's new/changed call sites are deployed, or gateway's internal-create endpoint will 400-reject them at runtime. Gateway tasks (1-4) must ship first.
- `ensureShareTokenForMeeting(meetingId)` (`collabute-meeting-service/src/meetings/services/share-link.service.ts:142`) returns `Promise<string | null>` (bare token, not a URL) and never throws. Every call site building a share URL must handle `null` (omit the button, matching the existing `{actionUrl ? <Button>... : null}` pattern already in `TranscriptReadyEmail`).
- Share URL format: `` `${process.env.SHARE_BASE_URL ?? 'https://collabute.com/share'}/${token}` `` — this exact fallback is already duplicated twice in `ShareLinkService` (`createShareLink`, `getShareLink`); Task 5 adds a small shared helper rather than duplicating it a third/fourth time.
- All gateway commands run from `/Users/behroozshahabedin/Documents/builds/collabute-gateway`; all meeting-service commands run from `/Users/behroozshahabedin/Documents/builds/collabute-meeting-service`, unless stated otherwise.

---

### Task 1 (gateway): New `UserNotificationType` enum values + migration

**Files:**
- Modify: `collabute-gateway/src/database/schema/enums.ts`
- Modify: `collabute-gateway/src/product/inbox/inbox.types.ts`
- Test: `collabute-gateway/src/database/schema/enums.spec.ts` (new — this enum has no existing test file; create one)

**Interfaces:**
- Produces: `UserNotificationType` gains `'MEETING_STARTING_SOON'` and `'ACTION_ITEM_DETECTED'`; gateway's internal-create endpoint accepts these values — consumed by meeting-service (Tasks 7, 8).

- [ ] **Step 1: Write the failing test**

`collabute-gateway/src/database/schema/enums.spec.ts`:
```ts
import { userNotificationTypeEnum } from './enums';

describe('userNotificationTypeEnum', () => {
  it('includes the meetings-phase notification types', () => {
    expect(userNotificationTypeEnum.enumValues).toEqual(
      expect.arrayContaining(['MEETING_STARTING_SOON', 'ACTION_ITEM_DETECTED']),
    );
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test -- src/database/schema/enums.spec.ts`
Expected: FAIL.

- [ ] **Step 3: Add the two enum values**

In `enums.ts`, change:
```ts
export const userNotificationTypeEnum = pgEnum('UserNotificationType', [
  'TASK_APPROVED',
  'TASK_UPDATED',
  'TASK_CREATED',
  'MEETING_COMPLETED',
  'TRANSCRIPT_READY',
  'SYNC_COMPLETED',
]);
```
to:
```ts
export const userNotificationTypeEnum = pgEnum('UserNotificationType', [
  'TASK_APPROVED',
  'TASK_UPDATED',
  'TASK_CREATED',
  'MEETING_COMPLETED',
  'TRANSCRIPT_READY',
  'SYNC_COMPLETED',
  'MEETING_STARTING_SOON',
  'ACTION_ITEM_DETECTED',
]);
```

- [ ] **Step 4: Mirror the same two values in the Zod validation schema**

In `src/product/inbox/inbox.types.ts`, change:
```ts
  type: z.enum([
    'TASK_APPROVED',
    'TASK_UPDATED',
    'TASK_CREATED',
    'MEETING_COMPLETED',
    'TRANSCRIPT_READY',
    'SYNC_COMPLETED',
  ]),
```
to:
```ts
  type: z.enum([
    'TASK_APPROVED',
    'TASK_UPDATED',
    'TASK_CREATED',
    'MEETING_COMPLETED',
    'TRANSCRIPT_READY',
    'SYNC_COMPLETED',
    'MEETING_STARTING_SOON',
    'ACTION_ITEM_DETECTED',
  ]),
```

- [ ] **Step 5: Run test to verify it passes**

Run: `pnpm test -- src/database/schema/enums.spec.ts`
Expected: PASS.

- [ ] **Step 6: Generate and apply the migration**

```bash
pnpm run db:generate
pnpm run db:migrate
```
Expected: a new file under `drizzle/` (e.g. `drizzle/0063_<slug>.sql`) that ONLY adds the two new enum labels via `ALTER TYPE "UserNotificationType" ADD VALUE IF NOT EXISTS '...'` (or equivalent — Postgres enum additions are additive, no table changes expected). Confirm no DROP/ALTER TABLE statements appear.

- [ ] **Step 7: Run the full gateway test suite**

Run: `pnpm test`
Expected: same 5 pre-existing baseline failures as always (mcp-registry, config.service NODE_ENV drift, websocket-proxy, session-enricher, google-oauth), nothing new.

- [ ] **Step 8: Commit**

```bash
git add src/database/schema/enums.ts src/database/schema/enums.spec.ts src/product/inbox/inbox.types.ts drizzle/
git commit -m "feat(inbox): add MEETING_STARTING_SOON and ACTION_ITEM_DETECTED notification types"
```

---

### Task 2 (gateway): `MeetingCompletedEmail` template

**Files:**
- Create: `collabute-gateway/src/core/email/templates/meeting-completed.tsx`
- Modify: `collabute-gateway/src/core/email/email-templates.registry.ts`
- Test: `collabute-gateway/src/core/email/email-templates.registry.spec.ts`

**Interfaces:**
- Produces: `EMAIL_TEMPLATES.MEETING_COMPLETED` registered — consumed by `EmailSenderWorker` (already built, Foundation phase) automatically once registered; no other gateway code changes.

- [ ] **Step 1: Write the failing test**

Add to the existing `email-templates.registry.spec.ts`:
```ts
  it('has a MEETING_COMPLETED template that renders the meeting title and action link', async () => {
    const template = EMAIL_TEMPLATES.MEETING_COMPLETED;
    expect(template).toBeDefined();

    const { subject, react } = template!(
      {
        userId: 'user_1',
        organizationId: 'org_1',
        type: 'MEETING_COMPLETED',
        category: 'MEETING_SUMMARY',
        title: 'Weekly sync',
        description: 'Your meeting has wrapped up.',
        actionUrl: 'https://collabute.com/share/abc123',
      },
      'https://gateway.collabute.com/email-preferences?token=abc',
    );

    expect(subject).toContain('Weekly sync');
    const html = await render(react);
    expect(html).toContain('Weekly sync');
    expect(html).toContain('https://collabute.com/share/abc123');
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test -- src/core/email/email-templates.registry.spec.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the template**

`src/core/email/templates/meeting-completed.tsx`:
```tsx
import { Button, Text } from '@react-email/components';
import { BaseLayout } from './base-layout';
import { BRAND } from './brand-tokens';

export interface MeetingCompletedEmailProps {
  meetingTitle: string;
  description?: string;
  actionUrl?: string;
  preferenceUrl: string;
}

export function MeetingCompletedEmail({
  meetingTitle,
  description,
  actionUrl,
  preferenceUrl,
}: MeetingCompletedEmailProps) {
  return (
    <BaseLayout
      previewText={`${meetingTitle} has wrapped up`}
      heading={meetingTitle}
      preferenceUrl={preferenceUrl}
    >
      <Text style={{ color: BRAND.foreground }}>
        {description ?? 'Your meeting has wrapped up.'}
      </Text>
      {actionUrl ? (
        <Button
          href={actionUrl}
          style={{
            backgroundColor: BRAND.primary,
            color: '#ffffff',
            padding: '12px 20px',
            borderRadius: '6px',
            fontSize: '14px',
          }}
        >
          View meeting
        </Button>
      ) : null}
    </BaseLayout>
  );
}
```

- [ ] **Step 4: Register in `EMAIL_TEMPLATES`**

In `email-templates.registry.ts`, add the import:
```ts
import { MeetingCompletedEmail } from './templates/meeting-completed';
```
And add to the `EMAIL_TEMPLATES` object (after the existing `TRANSCRIPT_READY` entry):
```ts
  MEETING_COMPLETED: (input, preferenceUrl) => ({
    subject: `Meeting wrapped up: ${input.title}`,
    react: MeetingCompletedEmail({
      meetingTitle: input.title,
      description: input.description,
      actionUrl: input.actionUrl,
      preferenceUrl,
    }),
  }),
```

- [ ] **Step 5: Run test to verify it passes**

Run: `pnpm test -- src/core/email/email-templates.registry.spec.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/core/email/templates/meeting-completed.tsx src/core/email/email-templates.registry.ts src/core/email/email-templates.registry.spec.ts
git commit -m "feat(email): add MEETING_COMPLETED email template"
```

---

### Task 3 (gateway): `MeetingStartingSoonEmail` template (no CTA button)

**Files:**
- Create: `collabute-gateway/src/core/email/templates/meeting-starting-soon.tsx`
- Modify: `collabute-gateway/src/core/email/email-templates.registry.ts`
- Test: `collabute-gateway/src/core/email/email-templates.registry.spec.ts`

**Interfaces:**
- Produces: `EMAIL_TEMPLATES.MEETING_STARTING_SOON` registered.

- [ ] **Step 1: Write the failing test**

Add to `email-templates.registry.spec.ts`:
```ts
  it('has a MEETING_STARTING_SOON template with no action button (per design decision — no share link exists pre-meeting)', async () => {
    const template = EMAIL_TEMPLATES.MEETING_STARTING_SOON;
    expect(template).toBeDefined();

    const { subject, react } = template!(
      {
        userId: 'user_1',
        organizationId: 'org_1',
        type: 'MEETING_STARTING_SOON',
        category: 'MEETING_SUMMARY',
        title: '10 min until: Weekly sync',
        description: 'Starts at 2:00:00 PM',
      },
      'https://gateway.collabute.com/email-preferences?token=abc',
    );

    expect(subject).toContain('Weekly sync');
    const html = await render(react);
    expect(html).toContain('Starts at 2:00:00 PM');
    expect(html).not.toContain('<a href'); // no CTA link/button in this template
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test -- src/core/email/email-templates.registry.spec.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the template**

`src/core/email/templates/meeting-starting-soon.tsx`:
```tsx
import { Text } from '@react-email/components';
import { BaseLayout } from './base-layout';
import { BRAND } from './brand-tokens';

export interface MeetingStartingSoonEmailProps {
  heading: string;
  description?: string;
  preferenceUrl: string;
}

export function MeetingStartingSoonEmail({
  heading,
  description,
  preferenceUrl,
}: MeetingStartingSoonEmailProps) {
  return (
    <BaseLayout previewText={heading} heading={heading} preferenceUrl={preferenceUrl}>
      <Text style={{ color: BRAND.foreground }}>
        {description ?? 'Your meeting is starting soon.'}
      </Text>
    </BaseLayout>
  );
}
```

- [ ] **Step 4: Register in `EMAIL_TEMPLATES`**

Add the import and entry:
```ts
import { MeetingStartingSoonEmail } from './templates/meeting-starting-soon';
```
```ts
  MEETING_STARTING_SOON: (input, preferenceUrl) => ({
    subject: input.title,
    react: MeetingStartingSoonEmail({
      heading: input.title,
      description: input.description,
      preferenceUrl,
    }),
  }),
```

- [ ] **Step 5: Run test to verify it passes**

Run: `pnpm test -- src/core/email/email-templates.registry.spec.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/core/email/templates/meeting-starting-soon.tsx src/core/email/email-templates.registry.ts src/core/email/email-templates.registry.spec.ts
git commit -m "feat(email): add MEETING_STARTING_SOON email template (no CTA button)"
```

---

### Task 4 (gateway): `ActionItemDetectedEmail` template (batched list)

**Files:**
- Create: `collabute-gateway/src/core/email/templates/action-item-detected.tsx`
- Modify: `collabute-gateway/src/core/email/email-templates.registry.ts`
- Modify: `collabute-gateway/src/core/email/email.service.ts` (thread `metadata` through, Step 0a)
- Modify: `collabute-gateway/src/core/email/email-sender.worker.ts` (thread `metadata` through, Step 0b)
- Test: `collabute-gateway/src/core/email/email-templates.registry.spec.ts`
- Test: `collabute-gateway/src/core/email/email.service.spec.ts` (Step 0c)
- Test: `collabute-gateway/src/core/email/email-sender.worker.spec.ts` (Step 0c)

**Interfaces:**
- Produces: `EMAIL_TEMPLATES.ACTION_ITEM_DETECTED` registered. Unlike the other two templates, this one needs a LIST of items, not just `title`/`description` — meeting-service (Task 8) will pass the list inside `metadata` (`CreateNotificationInput.metadata?: Record<string, unknown>`, already exists on the gateway-facing input type, `inbox.types.ts`).

**IMPORTANT — verified gap, not present in the Foundation phase's pipeline:** `metadata` is currently NOT threaded through anywhere past `CreateNotificationInput`. `EmailService.sendForNotification()` (`src/core/email/email.service.ts:12-30`) builds the Inngest event's `data` object WITHOUT a `metadata` field; `EmailSendEventData` (`src/core/email/email-sender.worker.ts:14-27`) has no `metadata` field either; and `EmailSenderWorker`'s template-input construction (inside `buildEmail`, same file) never passes one through. Without fixing all three, `input.metadata` will always be `undefined` when this template's builder function runs in production — the unit test below would still pass (it constructs `NotificationEmailInput` directly, bypassing the real pipeline), which is exactly why this must be fixed as real steps in this task, not assumed to already work. Steps 0a-0c below close this gap; do them BEFORE the template-specific steps.

- [ ] **Step 0a: Add `metadata` to `NotificationEmailInput` and thread it through `EmailService`**

In `email-templates.registry.ts`, add to `NotificationEmailInput`:
```ts
export interface NotificationEmailInput {
  userId: string;
  organizationId?: string;
  type: UserNotificationType;
  category?: string;
  title: string;
  description?: string;
  actionUrl?: string;
  sourceId?: string;
  metadata?: Record<string, unknown>;
}
```

In `email.service.ts`, add `metadata: input.metadata,` to the emitted event's `data` object (inside `sendForNotification`, after the existing `sourceId: input.sourceId,` line).

- [ ] **Step 0b: Add `metadata` to `EmailSendEventData` and pass it through `buildEmail`**

In `email-sender.worker.ts`, add `metadata?: Record<string, unknown>;` to the `EmailSendEventData` interface. In the `buildEmail` private method's notification-kind branch (where it constructs the object passed to `template(...)`), add `metadata: data.metadata,` alongside the existing `sourceId: data.sourceId,` line.

- [ ] **Step 0c: Write and run a regression test for the plumbing itself**

Add a test to `email.service.spec.ts` asserting `sendForNotification` includes `metadata` in the emitted event when `input.metadata` is set, and a test to `email-sender.worker.spec.ts` asserting `buildEmail`'s notification-kind path passes `metadata` through to the template call (you may need to register a temporary/throwaway template in a test-local registry mock, or check whichever existing test in that file already exercises the notification-kind `buildEmail` path and extend its assertions — read the current test structure before choosing). Run both specs, confirm PASS, before moving to Step 1.

- [ ] **Step 1: Write the failing test**

Add to `email-templates.registry.spec.ts`:
```ts
  it('has an ACTION_ITEM_DETECTED template that renders each detected action title from metadata', async () => {
    const template = EMAIL_TEMPLATES.ACTION_ITEM_DETECTED;
    expect(template).toBeDefined();

    const { subject, react } = template!(
      {
        userId: 'user_1',
        organizationId: 'org_1',
        type: 'ACTION_ITEM_DETECTED',
        category: 'MEETING_SUMMARY',
        title: '3 action items detected in Weekly sync',
        actionUrl: 'https://collabute.com/share/abc123',
        metadata: {
          actions: [
            { title: 'Send follow-up to design team', quote: 'we should follow up with design' },
            { title: 'Schedule Q3 planning', quote: 'lets get Q3 planning on the calendar' },
          ],
        },
      },
      'https://gateway.collabute.com/email-preferences?token=abc',
    );

    expect(subject).toContain('3 action items detected');
    const html = await render(react);
    expect(html).toContain('Send follow-up to design team');
    expect(html).toContain('Schedule Q3 planning');
  });

  it('renders gracefully with no actions in metadata', async () => {
    const template = EMAIL_TEMPLATES.ACTION_ITEM_DETECTED!;
    const { react } = template(
      {
        userId: 'user_1',
        organizationId: 'org_1',
        type: 'ACTION_ITEM_DETECTED',
        category: 'MEETING_SUMMARY',
        title: 'Action items detected',
      },
      'https://gateway.collabute.com/email-preferences?token=abc',
    );
    const html = await render(react);
    expect(html).toContain('Action items detected');
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test -- src/core/email/email-templates.registry.spec.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the template**

`src/core/email/templates/action-item-detected.tsx`:
```tsx
import { Button, Text } from '@react-email/components';
import { BaseLayout } from './base-layout';
import { BRAND } from './brand-tokens';

export interface ActionItemDetectedEmailItem {
  title: string;
  quote?: string;
}

export interface ActionItemDetectedEmailProps {
  heading: string;
  actions: ActionItemDetectedEmailItem[];
  actionUrl?: string;
  preferenceUrl: string;
}

export function ActionItemDetectedEmail({
  heading,
  actions,
  actionUrl,
  preferenceUrl,
}: ActionItemDetectedEmailProps) {
  return (
    <BaseLayout previewText={heading} heading={heading} preferenceUrl={preferenceUrl}>
      {actions.map((action, index) => (
        <Text key={index} style={{ color: BRAND.foreground, margin: '8px 0' }}>
          <strong>{action.title}</strong>
          {action.quote ? ` — "${action.quote}"` : ''}
        </Text>
      ))}
      {actionUrl ? (
        <Button
          href={actionUrl}
          style={{
            backgroundColor: BRAND.primary,
            color: '#ffffff',
            padding: '12px 20px',
            borderRadius: '6px',
            fontSize: '14px',
          }}
        >
          Review in Collabute
        </Button>
      ) : null}
    </BaseLayout>
  );
}
```

- [ ] **Step 4: Register in `EMAIL_TEMPLATES`, extracting the actions list from `metadata`**

Add the import:
```ts
import { ActionItemDetectedEmail } from './templates/action-item-detected';
```
Add the entry (with defensive extraction — `metadata.actions` is `unknown` at the type level since `metadata: Record<string, unknown>`):
```ts
  ACTION_ITEM_DETECTED: (input, preferenceUrl) => {
    const rawActions = input.metadata?.actions;
    const actions = Array.isArray(rawActions)
      ? rawActions
          .filter(
            (item): item is { title: string; quote?: string } =>
              typeof item === 'object' && item !== null && typeof (item as { title?: unknown }).title === 'string',
          )
          .map((item) => ({ title: item.title, quote: item.quote }))
      : [];

    return {
      subject: input.title,
      react: ActionItemDetectedEmail({
        heading: input.title,
        actions,
        actionUrl: input.actionUrl,
        preferenceUrl,
      }),
    };
  },
```

Note: `NotificationEmailInput` (defined in this same file, Foundation phase) needs a `metadata?: Record<string, unknown>` field added if it doesn't already have one — check the current interface before this step; if missing, add it consistent with the other optional fields.

- [ ] **Step 5: Run test to verify it passes**

Run: `pnpm test -- src/core/email/email-templates.registry.spec.ts`
Expected: PASS (both new test cases).

- [ ] **Step 6: Commit**

```bash
git add src/core/email/templates/action-item-detected.tsx src/core/email/email-templates.registry.ts src/core/email/email-templates.registry.spec.ts src/core/email/email.service.ts src/core/email/email.service.spec.ts src/core/email/email-sender.worker.ts src/core/email/email-sender.worker.spec.ts
git commit -m "feat(email): thread metadata through the send pipeline and add ACTION_ITEM_DETECTED email template (batched list)"
```

---

### Task 5 (meeting-service): Share-URL helper + fix `TRANSCRIPT_READY`'s `actionUrl`

**Files:**
- Modify: `collabute-meeting-service/src/meetings/services/share-link.service.ts`
- Modify: `collabute-meeting-service/src/inngest/workflows/meeting-processor.workflow.ts`
- Test: `collabute-meeting-service/src/meetings/services/share-link.service.spec.ts` (add to existing, or create if none exists — check first)

**Interfaces:**
- Produces: `ShareLinkService.buildShareUrl(token: string): string` — a new small helper consumed by this task AND Tasks 6/8 (avoids a 3rd/4th duplication of the `SHARE_BASE_URL` fallback logic already present twice in this file).

- [ ] **Step 1: Check the current test setup**

Run: `find src -iname "share-link.service*.ts"` and read the existing test file if one exists, to match its mocking conventions (drizzle mock style, env var handling) before adding a new test.

- [ ] **Step 2: Write the failing test for the new helper**

Add to the existing (or a new) `share-link.service.spec.ts`:
```ts
describe('buildShareUrl', () => {
  const originalEnv = process.env.SHARE_BASE_URL;

  afterEach(() => {
    process.env.SHARE_BASE_URL = originalEnv;
  });

  it('builds a URL from the default base when SHARE_BASE_URL is unset', () => {
    delete process.env.SHARE_BASE_URL;
    expect(service.buildShareUrl('abc123')).toBe('https://collabute.com/share/abc123');
  });

  it('builds a URL from SHARE_BASE_URL when set', () => {
    process.env.SHARE_BASE_URL = 'https://staging.collabute.com/share';
    expect(service.buildShareUrl('abc123')).toBe('https://staging.collabute.com/share/abc123');
  });
});
```

(Adjust `service` to match however this file's existing tests instantiate `ShareLinkService` — mirror the exact pattern already used for `createShareLink`/`getShareLink` tests.)

- [ ] **Step 3: Run to verify it fails**

Run: `pnpm test -- src/meetings/services/share-link.service.spec.ts`
Expected: FAIL — `buildShareUrl` doesn't exist yet.

- [ ] **Step 4: Add the helper, and refactor the two existing duplicated call sites to use it**

In `share-link.service.ts`, add this method to the class:
```ts
  buildShareUrl(token: string): string {
    const baseUrl = process.env.SHARE_BASE_URL ?? 'https://collabute.com/share';
    return `${baseUrl}/${token}`;
  }
```
Then replace the two existing inline duplications (in `createShareLink` and `getShareLink`) with calls to `this.buildShareUrl(token)` — read the current exact surrounding code first (lines ~124-125 and ~219-226 per earlier research) and make the minimal substitution without otherwise changing either method's behavior.

- [ ] **Step 5: Run to verify it passes**

Run: `pnpm test -- src/meetings/services/share-link.service.spec.ts`
Expected: PASS. Run the full existing test suite for this file to confirm the refactor of the two existing methods didn't change their behavior.

- [ ] **Step 6: Fix the `TRANSCRIPT_READY` call site's `actionUrl`**

In `meeting-processor.workflow.ts`, inside the `stream-overview` step, immediately before the existing `if (deps.inboxClient?.isAvailable() && transcription.wordCount !== 0) {` block (around line 226), add:
```ts
  const shareToken = await deps.shareLink?.ensureShareTokenForMeeting(meetingId);
  const shareUrl = shareToken ? deps.shareLink!.buildShareUrl(shareToken) : undefined;
```
Then change the existing notification's `actionUrl` field from:
```ts
    actionUrl: `/meetings/${meetingId}`,
```
to:
```ts
    actionUrl: shareUrl,
```
This calls `ensureShareTokenForMeeting` earlier than the existing `ensure-share-token-early` step (line 276) — that later step remains unchanged and is now a harmless idempotent no-op re-confirmation for this meeting (per the service's own caching logic, it returns the already-existing token instantly on a second call), not a duplicate side effect.

- [ ] **Step 7: Write a test for this call site's new behavior**

Check the existing test file for `meeting-processor.workflow.ts` (there should be one covering the `stream-overview` step, given `inboxClient.createNotification` is already asserted somewhere) — read it first, then update/add a test asserting the `TRANSCRIPT_READY` notification's `actionUrl` is now the share-link URL (mock `deps.shareLink.ensureShareTokenForMeeting` to resolve `'tok_123'` and `deps.shareLink.buildShareUrl` to resolve `'https://collabute.com/share/tok_123'`, then assert `inboxClient.createNotification` was called with `actionUrl: 'https://collabute.com/share/tok_123'`). Also add a case where `ensureShareTokenForMeeting` resolves `null` (share link couldn't be created) — assert `actionUrl` is `undefined` in that case, not a broken partial URL.

- [ ] **Step 8: Run to verify it passes**

Run: `pnpm test -- <the workflow test file>`
Expected: PASS.

- [ ] **Step 9: Run the full meeting-service test suite**

Run: `pnpm test`
Expected: PASS (or same pre-existing baseline as confirmed at the start of this task, if any exists in this repo — check before this task, since this repo hasn't been baselined yet in this project).

- [ ] **Step 10: Commit**

```bash
git add src/meetings/services/share-link.service.ts src/meetings/services/share-link.service.spec.ts src/inngest/workflows/meeting-processor.workflow.ts <the workflow test file>
git commit -m "fix(meetings): use the public share link as TRANSCRIPT_READY's actionUrl instead of a broken relative path"
```

---

### Task 6 (meeting-service): Add `MEETING_COMPLETED` notification at `notify-user-completed`

**Files:**
- Modify: `collabute-meeting-service/src/inngest/workflows/meeting-processor.workflow.ts`
- Test: same workflow test file as Task 5

**Interfaces:**
- Consumes: `ShareLinkService.buildShareUrl` (Task 5), gateway's `MEETING_COMPLETED` template (already existed pre-phase as an enum value; Task 2 gives it real content).

- [ ] **Step 1: Write the failing test**

Add a test asserting that, after the workflow reaches `notify-user-completed`, `inboxClient.createNotification` is called with `type: 'MEETING_COMPLETED'`, `category: 'MEETING_SUMMARY'`, `sourceId: meetingId`, and an `actionUrl` built from the share token. Mirror whatever mocking pattern Task 5's test used for `inboxClient`/`shareLink`.

- [ ] **Step 2: Run to verify it fails**

Expected: FAIL — no such call exists yet.

- [ ] **Step 3: Implement**

In `meeting-processor.workflow.ts`, the existing code (confirmed exact, lines ~848-884):
```ts
  const finalMeetingInfo = await step.run('update-status-completed', async () => {
    // ...unchanged...
  });

  // Safety net: ensure the cached public share link exists by COMPLETED.
  // Normally created earlier (ensure-share-token-early); this idempotently
  // reuses the existing token, or creates it if the early attempt no-oped
  // (e.g. the brief lagged). Self-contained (never throws), so it can't
  // fail the workflow.
  await step.run('ensure-share-token', async () => {
    await deps.shareLink?.ensureShareTokenForMeeting(meetingId);
  });

  await step.run('notify-user-completed', async () => {
    if (!finalMeetingInfo?.createdBy || !deps.websocket) {
      return;
    }

    deps.websocket.emitMeetingStatusChanged(finalMeetingInfo.createdBy, {
      meetingId,
      title: finalMeetingInfo.title || 'Untitled Meeting',
      previousStatus: 'TRANSCRIPT_READY',
      newStatus: 'COMPLETED',
    });

    console.log(`Notified user ${finalMeetingInfo.createdBy} of final meeting completion`);
  });
```

Change to capture the share token and add the inbox notification inside `notify-user-completed`, alongside (not replacing) the existing websocket emit:
```ts
  const finalMeetingInfo = await step.run('update-status-completed', async () => {
    // ...unchanged...
  });

  const completionShareToken = await step.run('ensure-share-token', async () => {
    return (await deps.shareLink?.ensureShareTokenForMeeting(meetingId)) ?? null;
  });

  await step.run('notify-user-completed', async () => {
    if (!finalMeetingInfo?.createdBy) {
      return;
    }

    if (deps.websocket) {
      deps.websocket.emitMeetingStatusChanged(finalMeetingInfo.createdBy, {
        meetingId,
        title: finalMeetingInfo.title || 'Untitled Meeting',
        previousStatus: 'TRANSCRIPT_READY',
        newStatus: 'COMPLETED',
      });
      console.log(`Notified user ${finalMeetingInfo.createdBy} of final meeting completion`);
    }

    if (deps.inboxClient?.isAvailable()) {
      const shareUrl = completionShareToken ? deps.shareLink!.buildShareUrl(completionShareToken) : undefined;
      await deps.inboxClient.createNotification({
        userId: finalMeetingInfo.createdBy,
        organizationId,
        category: 'MEETING_SUMMARY',
        type: 'MEETING_COMPLETED',
        title: `Meeting completed: ${finalMeetingInfo.title || 'Untitled Meeting'}`,
        description: 'Your meeting has wrapped up.',
        sourceType: 'MEETING',
        sourceId: meetingId,
        actionUrl: shareUrl,
      });
    }
  });
```
Note: this changes `notify-user-completed`'s guard from `if (!finalMeetingInfo?.createdBy || !deps.websocket) return;` to `if (!finalMeetingInfo?.createdBy) return;` with the websocket emit now separately conditional on `deps.websocket` inside — this is an intentional behavior widening (previously, if `deps.websocket` was undefined, the ENTIRE step no-op'd including a scenario where email should still fire; now the two concerns are independent). Confirm `organizationId` is already in scope at this point in the function (it is — used throughout the file per earlier research, e.g. in the `stream-overview` step).

- [ ] **Step 4: Run to verify it passes**

Expected: PASS.

- [ ] **Step 5: Run the full test suite**

Run: `pnpm test`
Expected: no new regressions vs. whatever baseline Task 5 established.

- [ ] **Step 6: Commit**

```bash
git add src/inngest/workflows/meeting-processor.workflow.ts <workflow test file>
git commit -m "feat(meetings): send a MEETING_COMPLETED notification when a meeting finishes processing"
```

---

### Task 7 (meeting-service): Fix meeting-starting-soon reminder's type/category

**Files:**
- Modify: `collabute-meeting-service/src/calendar/calendar-notification.service.ts`
- Test: `collabute-meeting-service/src/calendar/calendar-notification.service.spec.ts` (check if it exists; if so, update it — if not, this task's scope doesn't require creating a full new test suite for this file, just cover the changed call)

**Interfaces:**
- Fixes the existing `sendReminder()` call site to use the real type (Task 1) instead of a misused one, and add the missing `category`.

- [ ] **Step 1: Read the current exact code and existing tests**

Read `calendar-notification.service.ts`'s `sendReminder()` method (confirmed exact, lines ~158-172) and check for an existing spec file covering it.

- [ ] **Step 2: Write the failing test (or update the existing one)**

Assert that calling the reminder path results in `inboxClient.createNotification` being called with `type: 'MEETING_STARTING_SOON'` and `category: 'MEETING_SUMMARY'` (not the old `type: 'MEETING_COMPLETED'` with no category).

- [ ] **Step 3: Run to verify it fails**

Expected: FAIL against the current code.

- [ ] **Step 4: Implement the fix**

Change the existing call (confirmed exact, lines ~158-172):
```ts
    if (this.inboxClient.isAvailable() && event.organizationId) {
      const notification = await this.inboxClient.createNotification({
        userId: event.userId,
        organizationId: event.organizationId,
        type: 'MEETING_COMPLETED', // Reused; sourceType MEETING, metadata has reminderType
        title: `${reminderType === '10min' ? '10 min' : '1 min'} until: ${event.title}`,
        description: `Starts at ${event.startTime.toLocaleTimeString()}`,
        sourceType: 'MEETING',
        sourceId: event.id,
        metadata: { reminderType, eventId: event.id },
      });
```
to:
```ts
    if (this.inboxClient.isAvailable() && event.organizationId) {
      const notification = await this.inboxClient.createNotification({
        userId: event.userId,
        organizationId: event.organizationId,
        category: 'MEETING_SUMMARY',
        type: 'MEETING_STARTING_SOON',
        title: `${reminderType === '10min' ? '10 min' : '1 min'} until: ${event.title}`,
        description: `Starts at ${event.startTime.toLocaleTimeString()}`,
        sourceType: 'MEETING',
        sourceId: event.id,
        metadata: { reminderType, eventId: event.id },
      });
```
(No `actionUrl` added — per the design decision, this reminder has no CTA since no share link exists pre-meeting; Task 3's template already renders correctly without one.)

- [ ] **Step 5: Run to verify it passes**

Expected: PASS.

- [ ] **Step 6: Run the full test suite**

Expected: no regressions.

- [ ] **Step 7: Commit**

```bash
git add src/calendar/calendar-notification.service.ts <its test file>
git commit -m "fix(calendar): use MEETING_STARTING_SOON type and set category for reminder notifications (was reusing MEETING_COMPLETED with no category)"
```

---

### Task 8 (meeting-service): Batched `ACTION_ITEM_DETECTED` notification

**Files:**
- Modify: `collabute-meeting-service/src/inngest/workflows/meeting-processor.workflow.ts`
- Test: same workflow test file as Tasks 5/6

**Interfaces:**
- Consumes: `DetectedAction.proposal.title` (string), `DetectedAction.span.quote` (string) — the human-readable fields on the type returned by `ActionDetectorService.detectActions()` (`src/meetings/lib/detected-action.types.ts`). Consumes `ShareLinkService.buildShareUrl` (Task 5). Sends `metadata: { actions: [...] }` matching gateway's `ACTION_ITEM_DETECTED` template's expected shape (Task 4).

- [ ] **Step 1: Write the failing test**

Add a test asserting that, when `detectActions()` resolves a non-empty array, the workflow's `detect-smart-actions` step results in `inboxClient.createNotification` being called with `type: 'ACTION_ITEM_DETECTED'`, `category: 'MEETING_SUMMARY'`, `sourceId: meetingId`, `metadata.actions` containing `{ title, quote }` pairs mapped from the detected actions' `proposal.title`/`span.quote`, and that when `detectActions()` resolves an EMPTY array, no notification is sent at all (avoid a noisy "0 action items detected" email).

- [ ] **Step 2: Run to verify it fails**

Expected: FAIL.

- [ ] **Step 3: Implement**

The existing code (confirmed exact, lines 330-358):
```ts
        await step.run('detect-smart-actions', async () => {
          if (!deps.actionDetector?.isAvailable()) {
            return { detected: 0 };
          }
          if (!transcription.fullText?.trim()) {
            return { detected: 0 };
          }
          const segments = await deps.drizzle.db
            .select({
              id: transcriptionSegments.id,
              text: transcriptionSegments.text,
              startTime: transcriptionSegments.startTime,
              endTime: transcriptionSegments.endTime,
              speakerLabel: transcriptionSegments.speakerLabel,
            })
            .from(transcriptionSegments)
            .where(eq(transcriptionSegments.transcriptionId, transcription.id));
          const actions = await deps.actionDetector.detectActions({
            meetingId,
            transcriptionId: transcription.id,
            organizationId,
            fullText: transcription.fullText,
            segments,
            summary: briefResult?.summary,
            userId: currentMeeting?.createdBy || undefined,
            fromLivePass: false,
          });
          return { detected: actions.length };
        });
```

Change to notify when at least one action was detected:
```ts
        await step.run('detect-smart-actions', async () => {
          if (!deps.actionDetector?.isAvailable()) {
            return { detected: 0 };
          }
          if (!transcription.fullText?.trim()) {
            return { detected: 0 };
          }
          const segments = await deps.drizzle.db
            .select({
              id: transcriptionSegments.id,
              text: transcriptionSegments.text,
              startTime: transcriptionSegments.startTime,
              endTime: transcriptionSegments.endTime,
              speakerLabel: transcriptionSegments.speakerLabel,
            })
            .from(transcriptionSegments)
            .where(eq(transcriptionSegments.transcriptionId, transcription.id));
          const actions = await deps.actionDetector.detectActions({
            meetingId,
            transcriptionId: transcription.id,
            organizationId,
            fullText: transcription.fullText,
            segments,
            summary: briefResult?.summary,
            userId: currentMeeting?.createdBy || undefined,
            fromLivePass: false,
          });

          if (actions.length > 0 && currentMeeting?.createdBy && deps.inboxClient?.isAvailable()) {
            const actionShareToken = await deps.shareLink?.ensureShareTokenForMeeting(meetingId);
            const actionShareUrl = actionShareToken ? deps.shareLink!.buildShareUrl(actionShareToken) : undefined;

            await deps.inboxClient.createNotification({
              userId: currentMeeting.createdBy,
              organizationId,
              category: 'MEETING_SUMMARY',
              type: 'ACTION_ITEM_DETECTED',
              title: `${actions.length} action item${actions.length === 1 ? '' : 's'} detected in ${currentMeeting?.title ?? 'your meeting'}`,
              sourceType: 'MEETING',
              sourceId: meetingId,
              actionUrl: actionShareUrl,
              metadata: {
                actions: actions.map((action) => ({
                  title: action.proposal.title,
                  quote: action.span.quote,
                })),
              },
            });
          }

          return { detected: actions.length };
        });
```
Confirm `currentMeeting` (used for `.createdBy`/`.title`) is already in scope at this point in the function — it's referenced a few lines below in `get-background-meeting-info` and used as `currentMeeting?.createdBy` inside the existing `detectActions(...)` call itself, so it must already be defined earlier in the function; if the implementer finds it's NOT yet defined at this exact point (defined only later), stop and report BLOCKED/NEEDS_CONTEXT rather than reordering unrelated code — read enough of the surrounding function to confirm variable scoping before assuming this snippet is drop-in correct.

- [ ] **Step 4: Run to verify it passes**

Expected: PASS (both the "sends when actions detected" and "no-op when zero actions" cases).

- [ ] **Step 5: Run the full test suite**

Expected: no regressions.

- [ ] **Step 6: Commit**

```bash
git add src/inngest/workflows/meeting-processor.workflow.ts <workflow test file>
git commit -m "feat(meetings): send a batched ACTION_ITEM_DETECTED notification when smart-action detection finds any"
```

---

## What this plan intentionally does NOT do

- Does not fix the desktop app's in-app notification click-through (`inbox-dropdown.tsx`'s `console.log` no-op) — separate, pre-existing frontend routing gap, out of scope for an email-notifications project per user decision.
- Does not change `action-dispatcher.service.ts`'s existing `createNoteFromAction()` behavior for LOG_DECISION/SAVE_NOTE dispatch — that's a different, user-triggered notification path, not "action item detected."
- Does not add a real title/CTA to the meeting-starting-soon email beyond what's specified — no share link exists pre-meeting, confirmed as an accepted design tradeoff.
- Does not touch gateway's `NotificationCategory` enum (`MEETING_SUMMARY|TICKET_UPDATE|BLOCKER_ALERT`) — all 4 events in this phase use the existing `MEETING_SUMMARY` category, no new category needed.
