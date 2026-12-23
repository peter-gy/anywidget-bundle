export function abortError(): DOMException {
  return new DOMException("Anywidget bundle module request aborted", "AbortError");
}

export function isAbortError<Cause>(cause: Cause): cause is Cause & DOMException {
  return cause instanceof DOMException && cause.name === "AbortError";
}

/** Settles with the operation, or rejects as soon as the signal aborts. */
export function untilAborted<Value>(
  operation: Promise<Value>,
  signal: AbortSignal,
): Promise<Value> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(abortError());

    if (signal.aborted) {
      abort();
    }
    signal.addEventListener("abort", abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
