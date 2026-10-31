/** Thrown for invalid options, policies or costs. Always a programming error. */
export class ValidationError extends TypeError {
  override readonly name = "ValidationError";
}

/** Thrown when a store cannot complete an operation (connection, script or protocol failure). */
export class StoreError extends Error {
  override readonly name: string = "StoreError";
}

/** Thrown when a store operation exceeds `storeTimeoutMs`. */
export class StoreTimeoutError extends StoreError {
  override readonly name = "StoreTimeoutError";
}
