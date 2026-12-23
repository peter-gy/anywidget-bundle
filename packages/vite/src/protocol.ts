import type { AnyWidgetBundleModel } from "./types";

import { abortError } from "./abort";
import { createBundleId } from "./id";
import { isString } from "./guards";

const PROTOCOL_VERSION = 2;

const REQUEST_TYPE = "anywidget-bundle:request";

const RESPONSE_TYPE = "anywidget-bundle:response";

type PendingRequest = {
  path: string | null;
  accept(buffers: ReadonlyArray<DataView>): void;
  reject(cause: unknown): void;
};

export type ModuleReader = {
  read(path: string, signal: AbortSignal): Promise<string>;
  /** Settles when the model's kernel answers a request that carries no path. */
  probe(signal: AbortSignal): Promise<void>;
  dispose(): void;
};

export class BundleModuleRequestError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BundleModuleRequestError";
    this.code = code;
  }
}

export function createModuleReader(model: AnyWidgetBundleModel, signal: AbortSignal): ModuleReader {
  const pending = new Map<string, PendingRequest>();
  let disposed = false;

  // Custom responses can arrive out of order on a shared model channel. Match
  // both request ID and echoed path before accepting source.
  const onMessage: Parameters<AnyWidgetBundleModel["on"]>[1] = (
    message,
    buffers: Array<DataView>,
  ) => {
    if (!isResponseEnvelope(message)) {
      return;
    }

    const request = pending.get(message.id);

    if (!request) {
      return;
    }
    finish(message.id, () => {
      if (
        message.version !== PROTOCOL_VERSION ||
        (message.path !== null && !isString(message.path))
      ) {
        request.reject(invalidResponse(request.path));

        return;
      }

      if (message.path !== request.path) {
        request.reject(
          new BundleModuleRequestError(
            "path_mismatch",
            `Bundle module response path does not match ${request.path}.`,
          ),
        );

        return;
      }

      if (message.error !== undefined) {
        request.reject(
          isModuleError(message.error)
            ? new BundleModuleRequestError(message.error.code, message.error.message)
            : invalidResponse(request.path),
        );

        return;
      }

      request.accept(buffers);
    });
  };

  // Remove correlation state before settlement. Response, send failure,
  // withdrawal, and disposal may race.
  const finish = (id: string, complete: () => void) => {
    const request = pending.get(id);

    if (!request) {
      return;
    }
    pending.delete(id);
    complete();
  };

  const dispose = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    signal.removeEventListener("abort", dispose);
    model.off("msg:custom", onMessage);

    for (const [id, request] of pending) {
      finish(id, () => request.reject(abortError()));
    }
  };

  model.on("msg:custom", onMessage);
  signal.addEventListener("abort", dispose, { once: true });

  if (signal.aborted) {
    dispose();
  }

  const request = <Value>(
    path: string | null,
    withdrawal: AbortSignal,
    accept: (buffers: ReadonlyArray<DataView>) => Value,
  ) => {
    if (disposed || withdrawal.aborted) {
      return Promise.reject<Value>(abortError());
    }
    const id = createBundleId();

    return new Promise<Value>((resolve, reject) => {
      // Register before send because a model adapter may answer synchronously.
      pending.set(id, {
        path,
        reject,
        accept(buffers) {
          try {
            resolve(accept(buffers));
          } catch (error) {
            reject(error);
          }
        },
      });
      withdrawal.addEventListener("abort", () => finish(id, () => reject(abortError())), {
        once: true,
      });

      try {
        model.send({ type: REQUEST_TYPE, version: PROTOCOL_VERSION, id, path });
      } catch (error) {
        finish(id, () =>
          reject(
            new BundleModuleRequestError("send_failed", "Could not send a bundle module request.", {
              cause: error,
            }),
          ),
        );
      }
    });
  };

  return {
    read: (path, withdrawal) => request(path, withdrawal, (buffers) => decodeSource(path, buffers)),
    probe: (withdrawal) => request(null, withdrawal, () => undefined),
    dispose,
  };
}

function decodeSource(path: string, buffers: ReadonlyArray<DataView>): string {
  if (buffers.length !== 1) {
    throw new BundleModuleRequestError(
      "invalid_response",
      `Bundle module ${path} must return one binary buffer.`,
    );
  }

  try {
    // Python keeps correlation metadata in JSON and sends source as one
    // binary buffer so strict UTF-8 decoding happens at this boundary.
    return new TextDecoder("utf-8", { fatal: true }).decode(buffers[0]);
  } catch {
    throw new BundleModuleRequestError(
      "invalid_source",
      `Bundle module ${path} did not return valid UTF-8 source.`,
    );
  }
}

function invalidResponse(path: string | null): BundleModuleRequestError {
  return new BundleModuleRequestError(
    "invalid_response",
    `Bundle module ${path} returned an invalid response.`,
  );
}

interface ResponseEnvelope {
  type: typeof RESPONSE_TYPE;
  id: string;
  version?: unknown;
  path?: unknown;
  error?: unknown;
}

function isResponseEnvelope(value: unknown): value is ResponseEnvelope {
  return (
    value !== null &&
    typeof value === "object" &&
    "type" in value &&
    value.type === RESPONSE_TYPE &&
    "id" in value &&
    typeof value.id === "string"
  );
}

function isModuleError(value: unknown): value is { code: string; message: string } {
  return (
    value !== null &&
    typeof value === "object" &&
    "code" in value &&
    typeof value.code === "string" &&
    "message" in value &&
    typeof value.message === "string"
  );
}
