/**
 * Stop or steer: one rule, used by the Mac-agents prompt (mac-agent-tools.ts)
 * and by "Your setup" on the core route (chat-environment.ts), so the model
 * reads the same thing everywhere.
 */
export const STOP_OR_STEER_RULE =
  'Stop or steer: ask whether the user still wants this agent to finish the task. If yes, it is steering, even when they say "stop": a correction or a change to part of the work ("stop the search, opus 5.5 is the model", "stop looking in Drive", "stop running the full test suite", "don\'t touch the config", "no, not that file") goes to steerAgentJob, with what was wrong or what changes, what is meant, and that it should carry on with the task. If no, the run ends: "stop", "stop it", "cancel", "never mind", "drop it", "kill it", "stop, I\'ll do it myself" go to stopAgentJob. When they want another agent to do it instead ("cancel that, have Codex do it"), stop this run, then start the other with delegateToAgent.';
