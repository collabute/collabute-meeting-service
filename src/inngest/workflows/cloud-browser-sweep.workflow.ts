import { cron } from 'inngest';
import { inngest } from '../inngest.client';
import type { AgentSandboxService } from '../../agent-sandbox/agent-sandbox.service';

/**
 * Deletes cloud browser VMs left behind (a job that crashed, a Connect sites
 * window nobody closed). Jobs delete their own; this is the backstop, so no
 * VM bills for long by mistake.
 */
export function createCloudBrowserSweepWorkflow(deps: { sandbox: AgentSandboxService }) {
  return inngest.createFunction(
    { id: 'cloud-browser-sweep', retries: 0, triggers: [cron('*/10 * * * *')] },
    async ({ step }) => step.run('sweep', () => deps.sandbox.sweep()),
  );
}
