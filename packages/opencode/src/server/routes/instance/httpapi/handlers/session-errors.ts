import type { NotFoundError as StorageNotFoundError } from "@/storage/storage"
import { SessionShare } from "@/share/session"
import { Effect } from "effect"
import { HttpApiError } from "effect/unstable/httpapi"
import * as ApiError from "../errors"

type StorageNotFound = InstanceType<typeof StorageNotFoundError>

export function mapStorageNotFound<A, R>(self: Effect.Effect<A, StorageNotFound, R>) {
  return self.pipe(Effect.mapError((error) => ApiError.notFound(error.data.message)))
}

/** Share failures reach the client as a 401 when the account token is missing. */
export function mapShareFailure(error: unknown) {
  if (error instanceof SessionShare.ShareAccountError) return ApiError.unauthorized(error.message)
  return new HttpApiError.InternalServerError({})
}
