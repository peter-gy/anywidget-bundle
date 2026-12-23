import { abortError, isAbortError } from "./abort";
import { BundleModuleRequestError, type ModuleReader } from "./protocol";

const QUIET_MS = 1_000;

const TIMEOUT_MS = 30_000;

export type ModuleTransport = {
  /** Lends a model's channel until the returned function runs. */
  attach(reader: ModuleReader): () => void;
  read(path: string): Promise<string>;
};

// Every model that uses a bundle lends its channel, because the model that
// started a load can be disposed first. A channel can also die silently.
// JupyterLab keeps the models of a restarted kernel without a destroy event.
export function createModuleTransport(): ModuleTransport {
  // Ordered by the latest sign of life, which is an attachment or an answer.
  const readers = new Set<ModuleReader>();

  const touch = (reader: ModuleReader) => {
    if (readers.delete(reader)) readers.add(reader);
  };

  return {
    attach(reader) {
      readers.add(reader);

      return () => {
        readers.delete(reader);
        reader.dispose();
      };
    },
    read: (path) => readThroughAny(readers, touch, path),
  };
}

function readThroughAny(
  readers: ReadonlySet<ModuleReader>,
  touch: (reader: ModuleReader) => void,
  path: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const settled = new AbortController();
    const requested = new Set<ModuleReader>();
    let probed = new Set<ModuleReader>();
    let outstanding = 0;
    let quietMs = 0;
    let failure: unknown = abortError();

    const settle = (complete: () => void) => {
      if (settled.signal.aborted) return;
      globalThis.clearInterval(timer);
      settled.abort();
      complete();
    };

    const request = (reader: ModuleReader) => {
      requested.add(reader);
      probed = new Set();
      quietMs = 0;
      outstanding += 1;
      reader.read(path, settled.signal).then(
        (source) => {
          touch(reader);
          settle(() => resolve(source));
        },
        (error) => {
          outstanding -= 1;

          // Disposal says nothing about the bundle, so keep a real failure.
          if (!isAbortError(error)) failure = error;

          if (outstanding === 0) requestNext();
        },
      );
    };

    const requestNext = () => {
      const reader = [...readers].reverse().find((candidate) => !requested.has(candidate));

      if (reader) request(reader);
      else settle(() => reject(failure));
    };

    // A kernel answers in order. A probe that returns before the source shows
    // that the source was requested through a dead or blocked channel, while a
    // slow live kernel sends the source first and never sends it twice.
    const probe = (reader: ModuleReader) => {
      const round = probed;
      round.add(reader);
      quietMs = 0;
      reader.probe(settled.signal).then(
        () => {
          touch(reader);

          if (round === probed && !settled.signal.aborted) request(reader);
        },
        () => undefined,
      );
    };

    const timer = globalThis.setInterval(() => {
      quietMs += QUIET_MS;

      for (const reader of readers) {
        if (!requested.has(reader) && !probed.has(reader)) probe(reader);
      }

      if (quietMs >= TIMEOUT_MS) {
        settle(() => reject(isAbortError(failure) ? timeoutError(path) : failure));
      }
    }, QUIET_MS);

    requestNext();
  });
}

function timeoutError(path: string): BundleModuleRequestError {
  return new BundleModuleRequestError("timeout", `Timed out loading bundle module ${path}.`);
}
