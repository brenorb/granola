import { PUBLIC_ERROR_MESSAGES } from "./public-error-messages.js";

export const UNKNOWN_PUBLIC_ERROR = "Operation failed. Retry or recover pending operations; keep this profile's recovery data.";
export type PublicErrorCode = "recovery_pending" | "operation_failed";

function ownMessage(error: unknown): string | undefined {
  try {
    if (typeof error === "string") return error.length <= 1024 ? error : undefined;
    if (!(error instanceof Error)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(error, "message");
    return typeof descriptor?.value === "string" && descriptor.value.length <= 1024 ? descriptor.value : undefined;
  } catch { return undefined; }
}

export function publicErrorMessage(error: unknown): string {
  const message = ownMessage(error);
  return message !== undefined && PUBLIC_ERROR_MESSAGES.has(message) ? message : UNKNOWN_PUBLIC_ERROR;
}

export function publicRelayFailure(error: unknown): string {
  return ownMessage(error) === "Relay publication timed out" ? "Relay publication timed out" : "Relay did not acknowledge event";
}

export class PublicOperationError extends Error {
  readonly code: PublicErrorCode;
  constructor(error: unknown) {
    const message = publicErrorMessage(error);
    super(message);
    this.name = "GranolaError";
    this.code = message === "Trade recovery is waiting for mint evidence" ? "recovery_pending" : "operation_failed";
  }
}

/** Rebuild errors at API exits, retaining neither causes, extra fields nor original stacks. */
export function publicOperation<Result>(action: () => Result): Result {
  try {
    const result = action();
    if (result instanceof Promise) return result.catch(error => { throw new PublicOperationError(error); }) as Result;
    return result;
  } catch (error) { throw new PublicOperationError(error); }
}

type PublicMethodMap<T> = { [Key in keyof T as T[Key] extends (...args: never[]) => unknown ? Key : never]: true };

/** The exhaustive method map makes a new public method a compile-time review gate. */
export function protectPublicMethods<T extends object>(instance: T, methods: PublicMethodMap<T>): void {
  for (const name of Object.keys(methods) as Array<keyof T>) {
    const method = instance[name];
    if (typeof method !== "function") throw new Error("Public API method is invalid");
    Object.defineProperty(instance, name, { configurable: true, writable: true,
      value: function (this: T, ...args: unknown[]) { return publicOperation(() => Reflect.apply(method, this, args)); } });
  }
}
