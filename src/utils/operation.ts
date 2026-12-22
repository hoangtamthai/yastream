import { AsyncLocalStorage } from "node:async_hooks";

export type Failure =
  "failed" | "timeout" | "limited" | "unavailable" | "auth" | "cancelled";
export interface Operation {
  signal?: AbortSignal;
  deadline?: number;
  failure?: Failure;
  expiresAt?: number;
  background?: boolean;
  noMatch?: boolean;
  incomplete?: boolean;
}

// Scope nested HTTP calls to one provider operation. A caller sharing work does
// not own its lifetime, and background tasks never inherit a request deadline.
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

export function operationSignal(signal?: AbortSignal) {
  const parent = currentOperation()?.signal;
  return parent && signal
    ? AbortSignal.any([signal, parent])
    : (parent ?? signal);
}

export function timeRemaining() {
  const deadline = currentOperation()?.deadline;
  return deadline === undefined
    ? Infinity
    : Math.max(0, Math.floor(deadline - performance.now()));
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
