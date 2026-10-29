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
| `getTaskSuggestions` | Task service `/suggestions` | Read | Task service. New meetings no longer generate task-service suggestions (see below). |
| `getTaskCreationContext` | Gateway memory + task service | Read | Task service and memory. |
| `getMyTasks`, `getOverdueTasks`, `searchTasks`, `getProjectStatus`, `getRecentActivity` | Task service `/external-tasks*` with `providerType=COLLABUTE` | Read | Native Collabute tasks only. |
| `prepareCreateTask`, `prepareBulkCreateTasks`, `prepareUpdateTask`, `prepareBulkUpdateTasks`, `prepareAssignTask` | Task service `/external-tasks*` (`COLLABUTE`) | Write (internal) | Never Linear. |
| `prepareImplementTask` | Task service (creates a `COLLABUTE` task when needed) + coding agents | Write (external) | |
| `getSlackConversations`, `searchSlackMessages`, `listSlackChannels`, `getSlackChannelInfo`, `listSlackUsers`, `getSlackUserInfo`, `getSlackThreadReplies` | Communication service (Slack) | Read | Unchanged; moves to Slack's MCP later. |
| `prepareSendSlackMessage` | Communication service (Slack) | Write | Unchanged. |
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

## Left for the next phase

- **Memory.** `src/chat/agent-memory*.ts`, `src/chat/scope-memory.ts`,
  `src/common/clients/gateway-memory.client.ts` (`fetchWorkspaceContext`,
  `getTaskCreationContext`, memory injection on every turn),
  `src/context-graph/` (meeting/chat publishing, decision extraction, action
  detection), `src/common/clients/participant-context.client.ts` (meeting prep
  facts, calendar).
- **Slack tools via comms.** The seven Slack read tools and
  `prepareSendSlackMessage` (`CommunicationServiceClient`); Slack in
  detected-action SEND_MESSAGE dispatch; Slack as a DM delivery platform.
  They move to Slack's MCP connector: add `slack` to `MCP_CONNECTOR_PROVIDERS`
  in `src/common/clients/mcp-connector-tools.ts`.
- **iMessage via comms.** iMessage DM delivery (`sendDirectMessageToUser`,
  `pickDeliveryPlatform`, meeting prep, schedule runs) and the inbound iMessage
  agent channel (`POST /chat/agent-stream` with `source: 'imessage'`).
- **Remaining task-service calls.** Native Collabute task tools
  (`getMyTasks`, `getOverdueTasks`, `searchTasks`, `getProjectStatus`,
  `getRecentActivity`, `getTaskCreationContext`, `getTaskSuggestions`,
  `prepareCreateTask`, `prepareBulkCreateTasks`, `prepareUpdateTask`,
  `prepareBulkUpdateTasks`, `prepareAssignTask`, `prepareImplementTask`) all
  call `TASK_SERVICE_URL`. `POST /internal/...` in `src/internal/internal.controller.ts`
  is still called *by* the task service for WebSocket notifications.
- **Remaining comms calls.** `src/chat/chat.service.ts` (Slack tools),
  `src/meetings/services/action-dispatcher.service.ts` (Slack messages),
  `src/calendar/meeting-prep.service.ts` and
  `src/inngest/workflows/schedule.workflow.ts` (iMessage/Slack DMs).
- **Anything that reads Memgraph.** Nothing in this repo opens Memgraph
  directly. It is reached through the gateway by `GatewayMemoryClient`
  (`getMemory`, `getUserContext`), `ParticipantContextClient`, and the
  context-graph publisher and extractors in `src/context-graph/` (writes).
- **Confirm path behind the task service.** In `executePendingActionOnce`,
  confirmed Slack and Notion writes still sit behind the `TASK_SERVICE_URL`
  check. Connector writes were moved ahead of it; Slack and Notion should
  follow when the task service is retired.
