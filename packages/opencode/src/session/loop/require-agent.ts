// Shared "agent not found" policy for the session loop: resolve the agent or
// publish the standard Session.Event.Error (with the available-agents hint)
// and throw, so the error contract cannot drift between the five loop entry
// points (create-user-message, run-loop, shell, command, subtask).
import { Effect } from "effect"
import type { Agent } from "@/agent/agent"
import type { Bus } from "@/bus"
// Runtime access to Session.Event.Error happens only inside the generator
// body, matching the loop files' existing session↔loop import pattern.
import * as Session from "../session"
import type { SessionID } from "../schema"
import { NamedError } from "@opencode-ai/core/util/error"

interface Deps {
  agents: Agent.Interface
  bus: Bus.Interface
}

export const requireAgent = Effect.fn("session.loop.requireAgent")(function* (
  deps: Deps,
  name: string,
  sessionID: SessionID,
) {
  const agent = yield* deps.agents.get(name)
  if (agent) return agent
  const available = (yield* deps.agents.list()).filter((a) => !a.hidden).map((a) => a.name)
  const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
  const error = new NamedError.Unknown({ message: `Agent not found: "${name}".${hint}` })
  yield* deps.bus.publish(Session.Event.Error, { sessionID, error: error.toObject() })
  throw error
})
