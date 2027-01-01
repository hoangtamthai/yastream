import { AsyncLocalStorage } from "node:async_hooks";

export type Failure =
  "failed" | "timeout" | "limited" | "unavailable" | "auth" | "cancelled";
export interface Operation {
  failure?: Failure;
  expiresAt?: number;
  background?: boolean;
  noMatch?: boolean;
  incomplete?: boolean;
}

// Scope nested HTTP/DB calls to one provider operation.
const operations = new AsyncLocalStorage<Operation>();
export const currentOperation = () => operations.getStore();

export function withOperation<T>(operation: Operation, fn: () => T): T {
  return operations.run(operation, fn);
}

export function recordFailure(reason: Failure) {
  const operation = currentOperation();
  if (operation && (!operation.failure || operation.failure === "failed")) {
    operation.failure = reason;
  }
}

export function limitValidity(expiresAt: number) {
  const operation = currentOperation();
  if (operation) {
    operation.expiresAt = Math.min(operation.expiresAt ?? Infinity, expiresAt);
  }
}

// Only mark absence after a successful, complete provider search.
export function confirmedMiss() {
  const operation = currentOperation();
  if (operation) operation.noMatch = true;
}

export function markIncomplete() {
  const operation = currentOperation();
  if (operation) operation.incomplete = true;
}
