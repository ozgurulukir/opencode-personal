import { MessageID, PartID, SessionID } from "@/session/schema"
import { ModelID, ProviderID } from "@/provider/schema"
import { PermissionID } from "@/permission/schema"
import { SessionStatus } from "@/session/status"
import { Session } from "@/session/session"
import { MessageV2 } from "@/session/message-v2"
import { Todo } from "@/session/todo"
import { Snapshot } from "@/snapshot"
import { Permission } from "@/permission"
import { SessionMessage } from "@/v2/session-message"
import { Prompt } from "@/v2/session-prompt"
import { SessionV2 } from "@/v2/session"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiError, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/unstable/httpapi"
import { Authorization } from "../../middleware/authorization"
import { InstanceContextMiddleware } from "../../middleware/instance-context"
import {
  WorkspaceRoutingMiddleware,
  WorkspaceRoutingQuery,
  WorkspaceRoutingQueryFields,
} from "../../middleware/workspace-routing"
import { ApiNotFoundError, ApiUnauthorizedError } from "../../errors"
import {
  CommandPayload,
  DiffQuery,
  ForkPayload,
  InitPayload,
  PermissionResponsePayload,
  PromptPayload,
  RevertPayload,
  ShellPayload,
  SummarizePayload,
} from "../session"
import { QueryBoolean } from "../query"

export const SessionsQuery = Schema.Struct({
  ...WorkspaceRoutingQueryFields,
  limit: Schema.optional(
    Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(200)),
  ).annotate({
    description: "Maximum number of sessions to return. Defaults to the newest 50 sessions.",
  }),
  order: Schema.optional(Schema.Union([Schema.Literal("asc"), Schema.Literal("desc")])).annotate({
    description: "Session order for the first page. Use desc for newest first or asc for oldest first.",
  }),
  path: Schema.optional(Schema.String),
  roots: Schema.optional(QueryBoolean),
  scope: Schema.optional(Schema.Literals(["project"])).annotate({
    description: "Set to project to list sessions across the whole project instead of the routed directory.",
  }),
  start: Schema.optional(Schema.NumberFromString),
  search: Schema.optional(Schema.String),
  cursor: Schema.optional(
    Schema.String.annotate({
      description:
        "Opaque pagination cursor returned as cursor.previous or cursor.next in the previous response. Do not combine with order or filters.",
    }),
  ),
}).annotate({ identifier: "V2SessionsQuery" })

export const SessionGroup = HttpApiGroup.make("v2.session")
  .add(
    HttpApiEndpoint.get("sessions", "/api/session", {
      query: SessionsQuery,
      success: Schema.Struct({
        items: Schema.Array(SessionV2.Info),
        cursor: Schema.Struct({
          previous: Schema.String.pipe(Schema.optional),
          next: Schema.String.pipe(Schema.optional),
        }),
      }).annotate({ identifier: "V2SessionsResponse" }),
      error: HttpApiError.BadRequest,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.list",
        summary: "List v2 sessions",
        description:
          "Retrieve sessions in the requested order. Items keep that order across pages; use cursor.next or cursor.previous to move through the ordered list.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("prompt", "/api/session/:sessionID/prompt", {
      params: { sessionID: SessionID },
      query: WorkspaceRoutingQuery,
      payload: Schema.Struct({
        prompt: Prompt,
        delivery: SessionV2.Delivery.pipe(Schema.optional),
        // V1 PromptInput parity — the sync prompt must be able to pin the
        // agent/model/variant for this turn (e.g. `opencode --run`) without
        // extra switch round-trips.
        agent: Schema.String.pipe(Schema.optional),
        model: Schema.Struct({
          providerID: ProviderID,
          modelID: ModelID,
        }).pipe(Schema.optional),
        variant: Schema.String.pipe(Schema.optional),
        messageID: MessageID.pipe(Schema.optional),
      }),
      success: Schema.Struct({
        user: SessionMessage.User.pipe(Schema.optional),
        assistant: SessionMessage.Assistant.pipe(Schema.optional),
      }).annotate({ identifier: "V2PromptResponse" }),
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.prompt",
        summary: "Send v2 message",
        description:
          "Create a v2 session message and queue it for the agent loop. Returns the projected user message and, for synchronous delivery, the final assistant message.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("compact", "/api/session/:sessionID/compact", {
      params: { sessionID: SessionID },
      query: WorkspaceRoutingQuery,
      success: HttpApiSchema.NoContent,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.compact",
        summary: "Compact v2 session",
        description: "Compact a v2 session conversation.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("wait", "/api/session/:sessionID/wait", {
      params: { sessionID: SessionID },
      query: WorkspaceRoutingQuery,
      success: HttpApiSchema.NoContent,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.wait",
        summary: "Wait for v2 session",
        description: "Wait for a v2 session agent loop to become idle.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("context", "/api/session/:sessionID/context", {
      params: { sessionID: SessionID },
      query: WorkspaceRoutingQuery,
      success: Schema.Array(SessionMessage.Message),
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.context",
        summary: "Get v2 session context",
        description: "Retrieve the active context messages for a v2 session (all messages after the last compaction).",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("get", "/api/session/:sessionID", {
      params: { sessionID: SessionID },
      query: WorkspaceRoutingQuery,
      success: SessionV2.Info,
      error: ApiNotFoundError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.get",
        summary: "Get v2 session",
        description: "Retrieve a single v2 session by id.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.delete("remove", "/api/session/:sessionID", {
      params: { sessionID: SessionID },
      query: WorkspaceRoutingQuery,
      success: Schema.Boolean,
      error: ApiNotFoundError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.remove",
        summary: "Remove v2 session",
        description: "Remove a v2 session and its children.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.patch("update", "/api/session/:sessionID", {
      params: { sessionID: SessionID },
      query: WorkspaceRoutingQuery,
      payload: Schema.Struct({
        title: Schema.optional(Schema.String),
        permission: Schema.optional(Permission.Ruleset),
        time: Schema.optional(Schema.Struct({ archived: Schema.optional(Session.ArchivedTimestamp) })),
      }),
      success: SessionV2.Info,
      error: ApiNotFoundError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.update",
        summary: "Update v2 session",
        description: "Update properties of an existing v2 session, such as title, permission, or archived time.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("children", "/api/session/:sessionID/children", {
      params: { sessionID: SessionID },
      query: WorkspaceRoutingQuery,
      success: Schema.Array(SessionV2.Info),
      error: ApiNotFoundError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.children",
        summary: "Get v2 session children",
        description: "Retrieve the child sessions of a v2 session.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("abort", "/api/session/:sessionID/abort", {
      params: { sessionID: SessionID },
      query: WorkspaceRoutingQuery,
      success: Schema.Boolean,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.abort",
        summary: "Abort v2 session",
        description: "Abort the running agent loop for a v2 session.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("status", "/api/session/status", {
      query: WorkspaceRoutingQuery,
      success: Schema.Record(Schema.String, SessionStatus.Info),
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.status",
        summary: "Get v2 session statuses",
        description: "Retrieve the agent-loop status for all sessions in the instance.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("create", "/api/session", {
      query: WorkspaceRoutingQuery,
      payload: [HttpApiSchema.NoContent, Session.CreateInput],
      success: SessionV2.Info,
      error: [HttpApiError.BadRequest, ApiNotFoundError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.create",
        summary: "Create v2 session",
        description: "Create a new v2 session. Root sessions are shared automatically when auto-share is enabled.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("fork", "/api/session/:sessionID/fork", {
      params: { sessionID: SessionID },
      query: WorkspaceRoutingQuery,
      payload: ForkPayload,
      success: SessionV2.Info,
      error: ApiNotFoundError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.fork",
        summary: "Fork v2 session",
        description: "Create a new v2 session by forking an existing session at a specific message point.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("share", "/api/session/:sessionID/share", {
      params: { sessionID: SessionID },
      query: WorkspaceRoutingQuery,
      success: SessionV2.Info,
      error: [ApiUnauthorizedError, HttpApiError.InternalServerError, ApiNotFoundError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.share",
        summary: "Share v2 session",
        description: "Create a shareable link for a v2 session.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.delete("unshare", "/api/session/:sessionID/share", {
      params: { sessionID: SessionID },
      query: WorkspaceRoutingQuery,
      success: SessionV2.Info,
      error: [ApiUnauthorizedError, HttpApiError.InternalServerError, ApiNotFoundError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.unshare",
        summary: "Unshare v2 session",
        description: "Remove the shareable link for a v2 session, making it private again.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("summarize", "/api/session/:sessionID/summarize", {
      params: { sessionID: SessionID },
      query: WorkspaceRoutingQuery,
      payload: SummarizePayload,
      success: Schema.Boolean,
      error: ApiNotFoundError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.summarize",
        summary: "Summarize v2 session",
        description: "Generate a concise summary of the v2 session using AI compaction to preserve key information.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("init", "/api/session/:sessionID/init", {
      params: { sessionID: SessionID },
      query: WorkspaceRoutingQuery,
      payload: InitPayload,
      success: Schema.Boolean,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.init",
        summary: "Initialize v2 session",
        description:
          "Analyze the current application and create an AGENTS.md file with project-specific agent configurations.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("todo", "/api/session/:sessionID/todo", {
      params: { sessionID: SessionID },
      query: WorkspaceRoutingQuery,
      success: Schema.Array(Todo.Info),
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.todo",
        summary: "Get v2 session todo list",
        description: "Retrieve the todo list items for a v2 session.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("diff", "/api/session/:sessionID/diff", {
      params: { sessionID: SessionID },
      query: DiffQuery,
      success: Schema.Array(Snapshot.FileDiff),
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.diff",
        summary: "Get v2 session diff",
        description: "Retrieve the file diffs recorded for a v2 session, optionally up to a specific message.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("command", "/api/session/:sessionID/command", {
      params: { sessionID: SessionID },
      query: WorkspaceRoutingQuery,
      payload: CommandPayload,
      success: Schema.Struct({
        user: SessionMessage.User.pipe(Schema.optional),
        assistant: SessionMessage.Assistant.pipe(Schema.optional),
      }).annotate({ identifier: "V2CommandResponse" }),
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.command",
        summary: "Run v2 session command",
        description:
          "Run a command in a v2 session. Output is delivered through session events; the response carries the projected user and final assistant messages.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("shell", "/api/session/:sessionID/shell", {
      params: { sessionID: SessionID },
      query: WorkspaceRoutingQuery,
      payload: ShellPayload,
      success: HttpApiSchema.NoContent,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.shell",
        summary: "Run v2 session shell command",
        description: "Run a shell command in a v2 session. Output is delivered through session events.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("revert", "/api/session/:sessionID/revert", {
      params: { sessionID: SessionID },
      query: WorkspaceRoutingQuery,
      payload: RevertPayload,
      success: SessionV2.Info,
      error: ApiNotFoundError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.revert",
        summary: "Revert v2 session",
        description: "Revert a v2 session back to a previous message.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("unrevert", "/api/session/:sessionID/unrevert", {
      params: { sessionID: SessionID },
      query: WorkspaceRoutingQuery,
      success: SessionV2.Info,
      error: ApiNotFoundError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.unrevert",
        summary: "Unrevert v2 session",
        description: "Restore a v2 session that was previously reverted.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("predict", "/api/session/:sessionID/predict", {
      params: { sessionID: SessionID },
      query: WorkspaceRoutingQuery,
      success: Schema.Struct({ prediction: Schema.String }),
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.predict",
        summary: "Predict next v2 prompt",
        description:
          "Predict the next prompt for a v2 session. Returns an empty string when no suggestion is available.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("message", "/api/session/:sessionID/message/:messageID", {
      params: { sessionID: SessionID, messageID: MessageID },
      query: WorkspaceRoutingQuery,
      success: MessageV2.WithParts,
      error: ApiNotFoundError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.message",
        summary: "Get v2 session message",
        description: "Retrieve a single message with its parts from a v2 session.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.delete("deleteMessage", "/api/session/:sessionID/message/:messageID", {
      params: { sessionID: SessionID, messageID: MessageID },
      query: WorkspaceRoutingQuery,
      success: Schema.Boolean,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.deleteMessage",
        summary: "Delete v2 session message",
        description: "Delete a message and its parts from a v2 session.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.delete("deletePart", "/api/session/:sessionID/message/:messageID/part/:partID", {
      params: { sessionID: SessionID, messageID: MessageID, partID: PartID },
      query: WorkspaceRoutingQuery,
      success: Schema.Boolean,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.deletePart",
        summary: "Delete v2 session message part",
        description: "Delete a single part from a message in a v2 session.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.patch("updatePart", "/api/session/:sessionID/message/:messageID/part/:partID", {
      params: { sessionID: SessionID, messageID: MessageID, partID: PartID },
      query: WorkspaceRoutingQuery,
      payload: MessageV2.Part,
      success: MessageV2.Part,
      error: HttpApiError.BadRequest,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.updatePart",
        summary: "Update v2 session message part",
        description: "Update a single part of a message in a v2 session.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("permission", "/api/session/:sessionID/permissions/:permissionID", {
      params: { sessionID: SessionID, permissionID: PermissionID },
      query: WorkspaceRoutingQuery,
      payload: PermissionResponsePayload,
      success: Schema.Boolean,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.permission",
        summary: "Respond to v2 session permission",
        description: "Respond to a pending permission request in a v2 session.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("promptAsync", "/api/session/:sessionID/prompt_async", {
      params: { sessionID: SessionID },
      query: WorkspaceRoutingQuery,
      payload: PromptPayload,
      success: HttpApiSchema.NoContent,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.session.promptAsync",
        summary: "Send v2 message asynchronously",
        description:
          "Create a v2 session message and run the agent loop in the background. Failures are published as session error events.",
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "v2",
      description: "Experimental v2 routes.",
    }),
  )
  .middleware(InstanceContextMiddleware)
  .middleware(WorkspaceRoutingMiddleware)
  .middleware(Authorization)
