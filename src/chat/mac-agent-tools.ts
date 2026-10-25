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
  pickMacAgent,
  pickMacProject,
  type MacAgentsPresence,
} from './client-tools/mac-agents.service';

export const MAC_AGENT_TOOL_NAMES = [
  'delegateToAgent',
  'steerAgentJob',
  'stopAgentJob',
  'checkAgentJob',
] as const;

export const MAC_AGENT_TOOL_LABELS: Record<(typeof MAC_AGENT_TOOL_NAMES)[number], string> = {
  delegateToAgent: 'Handing it to an agent on your Mac',
  steerAgentJob: 'Passing that on',
  stopAgentJob: 'Stopping the agent',
  checkAgentJob: 'Checking on the agent',
};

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
        `Hands coding work to a coding agent on the user's Mac (signed in: ${agentNames}). Use it for ` +
        'anything done in code or a repository: fixing a bug or failing test, building or changing a feature, ' +
        'refactoring, writing tests, reviewing code, opening a pull request, or answering a question about ' +
        `a codebase. ${projectsLine} The agent runs there on the user's own plan, shows its progress in the ` +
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
      }),
      execute: async (args: unknown) => {
        const input = args as {
          title: string;
          task: string;
          agent?: 'auto' | (typeof MAC_AGENT_IDS)[number];
          project?: string;
        };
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
        if (projectNames.length === 0) {
          return {
            started: false,
            error:
              'No project folders are set up on the Mac. The user can add one in Collabute Settings, Agents on this Mac.',
          };
        }
        const picked = pickMacProject(deps.presence, input.project);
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

    steerAgentJob: {
      description:
        'Tells the coding agent working on the Mac something new while it runs ("add a test too", "use the ' +
        'other API", "don\'t touch the config"). Not for yes/no answers to its questions.',
      inputSchema: z.object({
        message: z
          .string()
          .trim()
          .min(1)
          .max(2_000)
          .describe("What to tell the agent, in the user's words"),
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

    stopAgentJob: {
      description: 'Stops the coding agent working on the Mac.',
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
