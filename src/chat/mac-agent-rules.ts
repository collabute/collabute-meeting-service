/**
 * Stop or steer: one rule, used by the Mac-agents prompt (mac-agent-tools.ts)
 * and by "Your setup" on the core route (chat-environment.ts), so the model
 * reads the same thing everywhere.
 */
export const STOP_OR_STEER_RULE =
  'Stop or steer: if the message also says what is meant or what to do instead, it is a correction, even when it says "stop" ("stop the search, opus 5.5 is the model", "stop looking in Drive, it\'s in Documents", "no, not that file"). Send a correction with steerAgentJob, with what the agent got wrong, what is meant, and that it should carry on with the original task. When the user only wants the work to end ("stop", "stop it", "cancel", "drop it", "kill it", "stop, I\'ll do it myself"), that is stopAgentJob.';
