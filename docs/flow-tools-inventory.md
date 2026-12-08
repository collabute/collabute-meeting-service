# Flow tools inventory

Every tool Flow (the chat and voice agent in `src/chat/`) can call after the
connector change (`feat/flow-connector-tools`). Tool sets are built per request in
`ChatService.buildTools` and filtered by `authorizeToolAccess`
(`src/chat/tool-authorization.ts`). Write tools named `prepare*` only store a
pending action and return a preview. The change happens when the user confirms
(`confirmAction`). Risk levels are in `src/chat/tool-risk.ts`.

Jira and Microsoft Teams tools are gone. Linear goes only through the user's
own Linear connector on the gateway.

## Tools

| Tool | Backend it hits | Read / write | Notes |
| --- | --- | --- | --- |
| `linear_<tool>` (e.g. `linear_list_issues`) | Gateway MCP `/api/mcp` → `linear.<tool>` → Linear's remote MCP server | Read | Listed per user from the gateway's `tools/list` (`McpToolBridgeClient.listConnectorTools`, cached 60 s, empty when the gateway is down). Tools with `readOnlyHint: true`. Token scope `linear:read`. |
| `prepare_linear_<tool>` (e.g. `prepare_linear_create_issue`) | Same, on confirm | Write (`mutate_external`) | Every connector tool not marked read-only. Stores a `connector_tool_call` pending action and returns a `connector_action_preview`. Runs on `confirmAction` with `linear:read linear:write`. "Not connected" tells the user to connect Linear in Settings › Connectors. |
| `fetchWorkspaceContext`, `getWorkspaceContext` (alias) | Gateway memory (`GatewayMemoryClient.getMemory`) | Read | Memory: moves in the next phase. |
| `searchCompanyBrain`, `getCompanyBrainSource`, `listCompanyBrainImports`, `getCompanyBrainIngestionStatus` | Gateway company brain | Read | |
| `prepareCompanyBrainIngestion`, `prepareCompanyBrainCorrection`, `prepareCompanyBrainRemoval` | Gateway company brain | Write (internal; removal is `destructive`) | Org admins only. |
| `getUpcomingCalendarEvents`, `getCalendarEventsForDate` | Meeting-service DB (synced calendars) | Read | |
| `prepareCreateCalendarEvent`, `prepareUpdateCalendarEvent`, `prepareDeleteCalendarEvent` | Outlook (gateway token) / CalDAV, from meeting-service | Write | Google Calendar is read-only. |
| `listBookingEventTypes`, `getBookingAvailableTimes` | Calendly / Cal.com (`BookingActionsService`) | Read | Only when one is connected. |
| `prepareCreateSchedulingLink`, `prepareBookMeeting`, `prepareRescheduleBooking`, `prepareCancelBooking` | Calendly / Cal.com | Write | |
| `prepareCreateSchedule` | Gateway schedules (`GatewayScheduleClient`) | Write (internal) | |
| `getRecentMeetings`, `getMeetingSummary`, `getMeetingTranscript`, `searchMeetings` | Meeting-service DB | Read | Action items stay on the meeting as suggestions. |
| `prepareImplementTask` | Coding agents (gateway `/api/implementations`, from the desktop strip) | Write (external) | Looks up a named task, or creates one from the title, through the gateway's `/internal/external-tasks`. |
| `listVercelTeams`, `listVercelProjects`, `getVercelProject`, `listVercelDeployments`, `getVercelDeployment`, `getVercelDeploymentBuildLogs`, `getVercelRuntimeLogs`, `getVercelAccessLink`, `fetchVercelUrl` | Gateway (`VercelMcpClient`) | Read | |
| `getVercelBillingCharges`, `summarizeVercelBilling`, `findVercelBillingOptimizationGaps` | Gateway (`VercelMcpClient`) | Read | Behind the Vercel billing flag. |
| `posthogListProjects` … `posthogSearchDocs` (14 tools) | Gateway MCP `posthog.*` | Read | |
| `githubListRepositories`, `githubSearchIssues`, `githubGetIssue`, `githubSearchPullRequests`, `githubGetPullRequest`, `githubGetFile`, `githubListWorkflowRuns` | Gateway MCP `github.*` | Read | |
| `githubProposeAction` | Gateway MCP `github.propose_action` | Propose only | Mints `write:propose`. |
| `searchNotion`, `getNotionPage`, `getNotionDataSource`, `queryNotionDataSource` | Gateway MCP `notion.*` | Read | |
| `prepareCreateNotionPage`, `prepareUpdateNotionPage` | Gateway MCP `notion.*` on confirm | Write | |
| `gmailGetProfile`, `gmailListLabels`, `gmailSearchMessages`, `gmailGetMessage`, `gmailGetThread`, `gmailGetAttachment` | Gateway MCP `gmail.*` | Read | |
| `getProductInsights`, `getBuildRecommendations`, `searchFeedback`, `getFeedbackItem`, `getPainPointDetails`, `getFeatureRequestDetails` | Gateway product insights / feedback APIs | Read | Behind the insights flag. |
| `webSearch`, `fetchWebPage` | Tavily | Read | Only when `TAVILY_API_KEY` is set. |
| `createArtifact` | Meeting-service artifact generation | Write (a chat file) | |
| `startBackgroundJob` | Meeting-service agent jobs (Inngest) | Write (internal) | Not inside a job. |
| `delegateToAgent`, `followUpAgentJob`, `steerAgentJob`, `answerAgentJob`, `stopAgentJob`, `checkAgentJob` | Coding agents on the user's Mac (desktop) | Write / read | Only while a Mac agent is online. |
| `browserListTabs`, `browserOpen`, `browserSnapshot`, `browserRead`, `browserFill`, `browserClick`, `browserScroll`, `browserWaitFor`, `browserWaitForUser`, `connectChrome` | The user's Chrome via the desktop / extension | Read / write | Sending, submitting or buying clicks need the user's OK. |
| `cloudBrowserOpen`, `cloudBrowserRead`, `cloudBrowserClick`, `cloudBrowserType`, `cloudBrowserScroll`, `cloudBrowserBack`, `cloudBrowserNeedsSignIn` | Cloud browser sandbox (background jobs only) | Read / write | Committing clicks need the user's OK. |
| `confirmAction` | Runs the stored pending action | Write | The only tool that executes prepared writes. |
| `search_tools`, `load_tools` | In-process tool registry | Read | Progressive disclosure meta-tools. |

## Removed in this change

- Linear through the task service: `prepareCreateLinearSubIssue`,
  `prepareUpdateLinearIssue`, `getIssueContext`, `findRelatedMeetings`,
  `getBacklogRiskTasks`, the Linear agent channel (`linearContext`,
  `linear-agent`), `TaskServiceClient` (deleted), `src/task-destination`
  (deleted). Task tools no longer route to a Linear or Jira destination.
- Meeting action items: `ActionDispatcherService` no longer calls
  `createTaskFromAction`. A CREATE_TASK action hands off to Flow with a
  `chatPrompt`, and Flow files the issue with `prepare_linear_create_issue`
  once the user confirms. The meeting processor no longer calls the task
  service's `/suggestions/generate`.
- Blocker escalation (`POST /internal/blocker-escalation/prepare`), which filed
  Linear or Jira tickets through the task service.
- Jira: `prepareCreateJiraSubTask`, `prepareUpdateJiraIssue`,
  `getJiraIssueContext`, the Jira agent channel (`jiraContext`, `jira-agent`).
- Microsoft Teams: all Teams read tools, `prepareSendTeamsMessage`, the Teams
  agent channel, Teams in detected-action messaging, and Teams as a DM delivery
  platform (`pickDeliveryPlatform` picks iMessage, then Slack). Joining and
  transcribing Teams meetings is unchanged.

## Removed with the task service, comms reads and the context graph

- Collabute task tools: `getTaskSuggestions`, `getTaskCreationContext`,
  `getMyTasks`, `getOverdueTasks`, `searchTasks`, `getProjectStatus`,
  `getRecentActivity`, `prepareCreateTask`, `prepareBulkCreateTasks`,
  `prepareUpdateTask`, `prepareBulkUpdateTasks`, `prepareAssignTask`, and their
  pending actions. Task requests go to the Linear connector tools.
- Slack read tools: `getSlackConversations`, `searchSlackMessages`,
  `listSlackChannels`, `getSlackChannelInfo`, `listSlackUsers`,
  `getSlackUserInfo`, `getSlackThreadReplies`.
- `src/context-graph/` (publisher, decision extractor). Action detection moved
  to `src/action-detection/`.
- The comms channel-monitor relay (`notification/suggestion.ready` →
  `suggestion:ready`) and the meeting processor's `slack/proactive.trigger`
  events.

## Removed with the communication service

- Slack sends: `prepareSendSlackMessage`, its `send_slack_message` pending
  action, the Slack connection check, and Slack in the routing classifier and
  the setup section. Flow says plainly that it can't read or message Slack.
- Detected-action SEND_MESSAGE: no longer detected (a follow-up goes to Flow as
  ASK_AI); an older one fails with a clear message instead of sending.
- iMessage and Slack DMs: meeting prep is stored and shown in the app only,
  schedule runs deliver to the inbox and email only, and the comms-only
  `POST /internal/prep-reports/claim-answer` endpoint is gone.
- `CommunicationServiceClient`, `COMMUNICATION_SERVICE_URL` and
  `TASK_SERVICE_URL`.
- Agent channels: `POST /chat/agent-stream`, `ChatService.streamAgentChat`
  and its `slack`/`imessage` sources (channel style, prep answers), which
  only comms called.

## Left for the next phase

- **Memory.** `src/chat/agent-memory*.ts`, `src/chat/scope-memory.ts`,
  `src/common/clients/gateway-memory.client.ts` (`fetchWorkspaceContext`,
  memory injection on every turn), `src/common/clients/participant-context.client.ts`
  (meeting prep facts, calendar).
- **Slack.** Returns as Slack's MCP connector: add `slack` to
  `MCP_CONNECTOR_PROVIDERS` in `src/common/clients/mcp-connector-tools.ts`.
- **Inbound inbox relay.** `POST /internal/emit-inbox-notification`
  (`src/internal/internal.controller.ts`) relays inbox notifications to the
  WebSocket; the gateway still calls it.
- **Implementations.** The desktop strip still expects a `taskId`, so
  `prepareImplementTask` looks up or creates one on the gateway. Both need to
  start from the title and prompt.
- **Evals.** `src/chat/evals/` cases and the offline planner in `run-evals.ts`
  still name the removed task and Slack read tools; retarget them to the Linear
  connector tools.
