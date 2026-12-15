import { BusEvent } from "@/bus/bus-event"
import { Schema } from "effect"

export const Event = {
  // Empty payloads use a Record (not Struct({})): Effect 4.2.1 encodes an
  // empty Struct as `{"not":{"type":"null"}}` → generated `unknown`, while a
  // Record encodes to `{type:"object"}` → `{[key: string]: unknown}`. The
  // wire payload stays `{}` either way. Decision: keep the widening
  // intentional — these two events have fixed, fieldless payloads, and the
  // decode/encode behavior is pinned in test/util/empty-payload-schema.test.ts.
  Connected: BusEvent.define("server.connected", Schema.Record(Schema.String, Schema.Unknown)),
  Disposed: BusEvent.define("global.disposed", Schema.Record(Schema.String, Schema.Unknown)),
}
