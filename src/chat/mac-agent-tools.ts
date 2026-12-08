import { z } from 'zod';
import type { ToolDefinition } from '../ai/vercel-ai.service';
import type { AgentJobsStore } from '../agent-jobs/agent-jobs.store';
import { isActiveJob } from '../agent-jobs/agent-jobs.types';
import type { MacAgentJobsService } from '../agent-jobs/mac-agent-jobs.service';
import type { AgentJobRecord } from '../database/schema/agent-jobs';
import type { UserContext } from './chat.types';
import {
  MAC_AGENT_IDS,
  MAC_AGENT_LABELS,
  macAgentOfJob,
  pickMacAgent,
  pickMacProject,
  type MacAgentsPresence,
} from './client-tools/mac-agents.service';
import { STOP_OR_STEER_RULE } from './mac-agent-rules';

export const MAC_AGENT_TOOL_NAMES = [
  'delegateToAgent',
  'followUpAgentJob',
  'steerAgentJob',
  'answerAgentJob',
  'stopAgentJob',
  'checkAgentJob',
] as const;

export const MAC_AGENT_TOOL_LABELS: Record<(typeof MAC_AGENT_TOOL_NAMES)[number], string> = {
  delegateToAgent: 'Handing it to an agent on your Mac',
  followUpAgentJob: 'Picking that back up on your Mac',
  steerAgentJob: 'Passing that on',
  answerAgentJob: 'Passing on your answer',
  stopAgentJob: 'Stopping the agent',
  checkAgentJob: 'Checking on the agent',
};

/**
 * Added to the system prompt while the user's Mac can take coding work. It
 * names the runs in progress, so a new chat ("tell Claude to also…", "stop
 * it") reaches them instead of starting another job.
 */
/** A run that ended this recently can still be followed up by name. */
const FOLLOW_UP_WINDOW_MS = 24 * 60 * 60_000;

export function macAgentsPrompt(
  recentJobs: AgentJobRecord[],
  now = Date.now(),
  options: { macControl?: boolean } = {},
): string {
  const running = recentJobs
    .filter((job) => job.executor === 'mac_app' && isActiveJob(job.status))
    .slice(0, 3);
  const endedAt = (job: AgentJobRecord) => {
    const at = job.finishedAt ?? job.updatedAt;
    return at ? new Date(at).getTime() : 0;
  };
  const finished = recentJobs
    .filter(
      (job) =>
        job.executor === 'mac_app' &&
        !isActiveJob(job.status) &&
        now - endedAt(job) < FOLLOW_UP_WINDOW_MS,
    )
    .slice(0, 3);
  const lines = [
    "## Coding agents on the user's Mac",
    "The user's Mac runs coding agents for them (delegateToAgent). Coding work in one of their projects (fix, build, refactor, test, review, open a PR, explain code) goes to delegateToAgent, not to cloud coding agents or a background job, unless the user asks for those. Pass on everything they said about the task.",
    options.macControl
      ? 'You use their Mac apps yourself with the mac_* tools (reading the screen, pasting, typing, clicking, menus). delegateToAgent with mode "computer" is only for a long multi-step job in their apps that would take you many minutes, or when the user names an agent to do it.'
      : 'A task in an app on their Mac that none of your own tools can do (a Numbers sheet, a Notes note, a form in Safari, a desktop app) goes to delegateToAgent with mode "computer".',
  ];
  if (running.length) {
    lines.push(
      `Working on the Mac right now: ${running
        .map(
          (job) =>
            `"${job.title}" (jobId ${job.id}, ${
              // The question quotes agent output; it stays out of the prompt.
              job.status === 'needs_you' ? 'waiting for a yes or no' : job.status
            })`,
        )
        .join('; ')}.`,
      'What the user says about that work is about this run, not a new job: "tell it…", "also…", "use X instead" go to steerAgentJob; a yes or no to its question goes to answerAgentJob; "how\'s it going" to checkAgentJob.',
      `${STOP_OR_STEER_RULE} Answering a question it asked is answerAgentJob only for a yes or no the user actually gave.`,
    );
  } else {
    lines.push(
      'While an agent runs, "tell it…" goes to steerAgentJob, a yes or no to its question to answerAgentJob, "stop it" to stopAgentJob, and "how\'s it going" to checkAgentJob.',
    );
  }
  if (finished.length) {
    lines.push(
      `Finished on the Mac recently, newest first: ${finished
        .map((job) => `"${job.title}" (jobId ${job.id}, ${job.status})`)
        .join('; ')}.`,
      'More work on what a finished run did ("now open a PR for it", "also fix the lint", "the test still fails", "have Codex review it") goes to followUpAgentJob, so the agent keeps what it learned. A new, unrelated task goes to delegateToAgent.',
    );
  }
  return lines.join('\n');
}

export interface MacAgentToolDeps {
  presence: MacAgentsPresence;
  userContext: UserContext;
  /** The chat this turn belongs to; the job links back to it. */
  conversationId?: string;
  jobs: MacAgentJobsService;
  store: Pick<AgentJobsStore, 'getForUser' | 'listForUser'>;
}

/**
 * Flow's tools for the coding agents on the user's Mac: hand work to one,
 * tell it something mid-run, stop it, and check on it. Offered only while the
 * desktop is online with at least one signed-in agent.
 */
export function buildMacAgentTools(deps: MacAgentToolDeps): Record<string, ToolDefinition> {
  const signedIn = deps.presence.agents.filter((agent) => agent.signedIn).map((agent) => agent.id);
  const agentNames = signedIn.map((id) => MAC_AGENT_LABELS[id]).join(', ');
  const projectNames = deps.presence.projects.map((project) => project.name);
  const projectsLine = projectNames.length
    ? `Projects on their Mac: ${projectNames.slice(0, 20).join(', ')}.`
    : 'No project folders are set up on their Mac yet.';

  const findJob = async (jobId: string | undefined): Promise<AgentJobRecord | null> => {
    if (jobId) {
      const job = await deps.store.getForUser(deps.userContext.userId, jobId);
      return job?.executor === 'mac_app' ? job : null;
    }
    const recent = await deps.store.listForUser(deps.userContext.userId, 20);
    return recent.find((job) => job.executor === 'mac_app' && isActiveJob(job.status)) ?? null;
  };
  const noJob = { ok: false, error: 'No agent is working on the Mac right now.' };
  const jobIdField = z
    .string()
    .trim()
    .max(64)
    .optional()
    .describe('The job id from delegateToAgent. Leave out for the latest run on the Mac.');

  return {
    delegateToAgent: {
      description:
        `Hands work to an agent on the user's Mac (signed in: ${agentNames}). Mode "code" (default) is ` +
        'anything done in code or a repository: fixing a bug or failing test, building or changing a feature, ' +
        'refactoring, writing tests, reviewing code, opening a pull request, or answering a question about ' +
        `a codebase. ${projectsLine} Mode "computer" is a long, multi-step task in the user's own Mac apps ` +
        '(Notes, Numbers, Mail, Calendar, Safari, any app) that takes an agent many minutes, or one the user ' +
        'asked an agent to do; no project needed. Reading the screen, pasting, typing or clicking in an app ' +
        `is not for an agent: do it yourself with the mac_* tools when you have them. The agent runs there on the user's own plan, shows its progress in the ` +
        'app, asks the user before risky commands, and the user is told when it finishes. After starting it, ' +
        'reply in one short sentence, e.g. "On it, Claude has it." If it returns project choices, ask which ' +
        'one, naming them.',
      inputSchema: z.object({
        title: z
          .string()
          .trim()
          .min(3)
          .max(80)
          .describe('What it does, in 3 to 6 words, e.g. "Fix the flaky upload test"'),
        task: z
          .string()
          .trim()
          .min(10)
          .max(8_000)
          .describe(
            "The whole task in the user's words plus every detail they gave (files, names, errors, what done looks like), so the agent can work without asking",
          ),
        agent: z
          .enum(['auto', ...MAC_AGENT_IDS])
          .default('auto')
          .describe('The agent the user named; auto when they did not name one'),
        project: z
          .string()
          .trim()
          .max(120)
          .optional()
          .describe('The project or repo the user named, as they said it'),
        mode: z
          .enum(['code', 'computer'])
          .default('code')
          .describe('"computer" for tasks in the user\'s Mac apps rather than in code'),
      }),
      execute: async (args: unknown) => {
        const input = args as {
          title: string;
          task: string;
          agent?: 'auto' | (typeof MAC_AGENT_IDS)[number];
          project?: string;
          mode?: 'code' | 'computer';
        };
        const computer = input.mode === 'computer';
        const agent = pickMacAgent(deps.presence, input.agent ?? 'auto');
        if (!agent) {
          const named =
            input.agent && input.agent !== 'auto' ? MAC_AGENT_LABELS[input.agent] : null;
          return {
            started: false,
            error: named
              ? `${named} isn't signed in on the Mac. Signed in: ${agentNames || 'none'}.`
              : 'No coding agent is signed in on the Mac.',
          };
        }
        if (projectNames.length === 0 && !computer) {
          return {
            started: false,
            error:
              'No project folders are set up on the Mac. The user can add one in Collabute Settings, Agents on this Mac.',
          };
        }
        // Computer-mode tasks only use a project when the user named one.
        const picked =
          computer && !input.project?.trim()
            ? { project: undefined }
            : pickMacProject(deps.presence, input.project);
        if ('choices' in picked) {
          return {
            started: false,
            needsProject: true,
            projects: picked.choices.slice(0, 10),
            hint: 'Ask which project, naming up to three of them, then call again with it.',
          };
        }
        try {
          const job = await deps.jobs.start({
            userContext: deps.userContext,
            agent,
            project: picked.project,
            mode: computer ? 'computer' : 'code',
            title: input.title,
            task: input.task,
            sourceConversationId: deps.conversationId ?? null,
          });
          if (job.status === 'failed') {
            return { started: false, error: 'The Mac went offline before the agent could start.' };
          }
          return {
            started: true,
            jobId: job.id,
            agent: MAC_AGENT_LABELS[agent],
            project: picked.project,
          };
        } catch (error) {
          return {
            started: false,
            error: error instanceof Error ? error.message : 'Could not start the agent',
          };
        }
      },
    },

    followUpAgentJob: {
      description:
        'Gives an agent on the Mac more work on a run that already ended ("now open a PR for it", "also fix ' +
        'the lint", "the test still fails", "have Codex review what Claude did"). The same agent picks up its ' +
        'earlier conversation in the same folder, so it knows what it did; another agent gets a summary of it. ' +
        'For a run still working, this passes the words on instead. After starting it, reply in one short ' +
        'sentence, e.g. "On it, Claude\'s picking it back up."',
      inputSchema: z.object({
        title: z
          .string()
          .trim()
          .min(3)
          .max(80)
          .describe('What the follow-up does, in 3 to 6 words, e.g. "Open the PR"'),
        task: z
          .string()
          .trim()
          .min(3)
          .max(8_000)
          .describe("What to do now, in the user's words plus every detail they gave"),
        agent: z
          .enum(['same', ...MAC_AGENT_IDS])
          .default('same')
          .describe('Another agent only when the user named one; otherwise same'),
        jobId: z
          .string()
          .trim()
          .max(64)
          .optional()
          .describe("The earlier run's jobId. Leave out for the latest run on the Mac."),
      }),
      execute: async (args: unknown) => {
        const input = args as {
          title: string;
          task: string;
          agent?: 'same' | (typeof MAC_AGENT_IDS)[number];
          jobId?: string;
        };
        const earlier = input.jobId
          ? await findJob(input.jobId)
          : ((await deps.store.listForUser(deps.userContext.userId, 20)).find(
              (job) => job.executor === 'mac_app',
            ) ?? null);
        if (!earlier) return { started: false, error: 'No agent has run on the Mac yet.' };
        // Still working: the user's words are for this run.
        if (isActiveJob(earlier.status)) {
          const sent = await deps.jobs.steer(earlier, input.task);
          return sent
            ? { started: false, steered: true, job: earlier.title }
            : { started: false, error: "The Mac isn't connected right now." };
        }
        const wanted = input.agent && input.agent !== 'same' ? input.agent : macAgentOfJob(earlier);
        const agent = pickMacAgent(deps.presence, wanted ?? 'auto');
        if (!agent) {
          const name = wanted ? MAC_AGENT_LABELS[wanted] : 'That agent';
          return {
            started: false,
            error: `${name} isn't signed in on the Mac. Signed in: ${agentNames || 'none'}.`,
          };
        }
        try {
          const job = await deps.jobs.start({
            userContext: deps.userContext,
            agent,
            title: input.title,
            task: input.task,
            sourceConversationId: deps.conversationId ?? null,
            continues: earlier,
          });
          if (job.status === 'failed') {
            return {
              started: false,
              error: 'The Mac went offline before the agent could start.',
            };
          }
          return {
            started: true,
            jobId: job.id,
            agent: MAC_AGENT_LABELS[agent],
            continues: earlier.title,
          };
        } catch (error) {
          return {
            started: false,
            error: error instanceof Error ? error.message : 'Could not start the agent',
          };
        }
      },
    },

    steerAgentJob: {
      description:
        'Tells the coding agent working on the Mac something new while it runs ("add a test too", "use the ' +
        'other API", "don\'t touch the config"), including corrections and changes to part of the work ' +
        'that say "stop" while the task goes on ("stop searching for that folder, it\'s the model name"). ' +
        'Not for yes/no answers to its questions.',
      inputSchema: z.object({
        message: z
          .string()
          .trim()
          .min(1)
          .max(2_000)
          .describe(
            "What to tell the agent: the user's words, plus what they meant when the words alone would not be clear to it. For a correction: what was wrong, what is meant, and to carry on with the task.",
          ),
        jobId: jobIdField,
      }),
      execute: async (args: unknown) => {
        const { message, jobId } = args as { message: string; jobId?: string };
        const job = await findJob(jobId);
        if (!job || !isActiveJob(job.status)) return noJob;
        const sent = await deps.jobs.steer(job, message);
        return sent
          ? { ok: true, job: job.title }
          : { ok: false, error: "The Mac isn't connected right now." };
      },
    },

    answerAgentJob: {
      description:
        "Gives the user's yes or no to the question a coding agent on the Mac is waiting on (run this command? " +
        'edit that file?). Only after the user actually answered.',
      inputSchema: z.object({
        approve: z.boolean().describe('true when the user said yes, false for no'),
        jobId: jobIdField,
      }),
      execute: async (args: unknown) => {
        const { approve, jobId } = args as { approve: boolean; jobId?: string };
        const job = await findJob(jobId);
        if (!job || job.status !== 'needs_you' || !job.approval) {
          return { ok: false, error: 'The agent on the Mac is not waiting for an answer.' };
        }
        await deps.jobs.decide(job, approve);
        return { ok: true, answered: approve ? 'yes' : 'no', question: job.approval.question };
      },
    },

    stopAgentJob: {
      description:
        'Ends the run of the agent working on the Mac, when the user no longer wants it to finish the task ' +
        '("stop", "cancel", "never mind", "stop, I\'ll do it myself"). A correction or a change to part of the ' +
        'work while the task goes on ("stop the search, it\'s the model name", "stop running the full suite") ' +
        'is steerAgentJob.',
      inputSchema: z.object({ jobId: jobIdField }),
      execute: async (args: unknown) => {
        const { jobId } = (args ?? {}) as { jobId?: string };
        const job = await findJob(jobId);
        if (!job || !isActiveJob(job.status)) return noJob;
        await deps.jobs.stop(job);
        return { ok: true, stopped: job.title };
      },
    },

    checkAgentJob: {
      description:
        "Checks on a coding agent's run on the Mac: what it's doing now, its last steps, a question it's " +
        'waiting on, or how it ended.',
      inputSchema: z.object({ jobId: jobIdField }),
      execute: async (args: unknown) => {
        const { jobId } = (args ?? {}) as { jobId?: string };
        const job =
          (await findJob(jobId)) ??
          (await deps.store.listForUser(deps.userContext.userId, 20)).find(
            (candidate) => candidate.executor === 'mac_app',
          ) ??
          null;
        if (!job) return { ok: false, error: 'No agent has run on the Mac yet.' };
        return {
          ok: true,
          title: job.title,
          status: job.status,
          now: job.detail,
          waitingOn: job.approval?.question ?? null,
          lastSteps: (job.steps ?? []).slice(-5).map((step) => step.label),
          result: job.result?.text?.slice(0, 1_500) ?? null,
          error: job.error,
        };
      },
    },
  };
}
