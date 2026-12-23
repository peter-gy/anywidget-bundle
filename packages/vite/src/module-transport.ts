import { isAbortError } from "./abort";
import { BundleModuleRequestError } from "./protocol";
import type { ModuleReader } from "./protocol";

const QUIET_MS = 1000;

const TIMEOUT_MS = 30_000;

export type ModuleTransport = {
  /** Lends a model's channel until the returned function runs. */
  attach: (reader: ModuleReader) => () => void;
  read: (path: string) => Promise<string>;
};

type ReaderPool = {
  /** Ordered by the latest sign of life, which is an attachment or an answer. */
  readers: Set<ModuleReader>;
  /** Resumes the reads that lost every model that could carry them. */
  parked: Set<() => void>;
};

// Every model that uses a bundle lends its channel, because the model that
// started a load can be disposed first. A channel can also die silently.
// JupyterLab keeps the models of a restarted kernel without a destroy event.
export function createModuleTransport(): ModuleTransport {
  const pool: ReaderPool = { readers: new Set(), parked: new Set() };

  return {
    attach(reader) {
      pool.readers.add(reader);

      for (const resume of pool.parked) {
        resume();
      }

      return () => {
        pool.readers.delete(reader);
        reader.dispose();
      };
    },
    read: (path) => readThroughAny(pool, path),
  };
}

function readThroughAny({ readers, parked }: ReaderPool, path: string): Promise<string> {
  const touch = (reader: ModuleReader) => {
    if (readers.delete(reader)) {
      readers.add(reader);
    }
  };

  return new Promise((resolve, reject) => {
    const settled = new AbortController();
    const requested = new Set<ModuleReader>();
    let probed = new Set<ModuleReader>();
    let outstanding = 0;
    let quietMs = 0;
    let timer: ReturnType<typeof globalThis.setInterval> | undefined;
    let failure: unknown;

    const stopWatching = () => {
      globalThis.clearInterval(timer);
      timer = undefined;
    };

    const settle = (complete: () => void) => {
      if (settled.signal.aborted) {
        return;
      }
      stopWatching();
      settled.abort();
      complete();
    };

    const request = (reader: ModuleReader) => {
      requested.add(reader);
      probed = new Set();
      quietMs = 0;
      outstanding += 1;
      timer ??= globalThis.setInterval(watch, QUIET_MS);
      reader.read(path, settled.signal).then(
        (source) => {
          touch(reader);
          settle(() => resolve(source));
        },
        (error: unknown) => {
          outstanding -= 1;

          // Disposal says nothing about the bundle, so keep a real failure.
          if (!isAbortError(error)) {
            failure = error;
          }

          if (outstanding === 0 && !settled.signal.aborted) {
            requestNext();
          }
        },
      );
    };

    const requestNext = () => {
      const reader = [...readers].reverse().find((candidate) => !requested.has(candidate));

      if (reader) {
        request(reader);
      } else if (failure !== undefined) {
        settle(() => reject(failure));
      } else {
        // Rejecting here would reach app code that outlives these models. An app
        // that keeps its import promise would then fail for every later model.
        stopWatching();
        parked.add(resume);
      }
    };

    const resume = () => {
      parked.delete(resume);
      requestNext();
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

          if (round === probed && !settled.signal.aborted) {
            request(reader);
          }
        },
        () => undefined,
      );
    };

    const watch = () => {
      quietMs += QUIET_MS;

      for (const reader of readers) {
        if (!requested.has(reader) && !probed.has(reader)) {
          probe(reader);
        }
      }

      if (quietMs >= TIMEOUT_MS) {
        settle(() => reject(failure ?? timeoutError(path)));
      }
    };

    requestNext();
  });
}

function timeoutError(path: string): BundleModuleRequestError {
  return new BundleModuleRequestError("timeout", `Timed out loading bundle module ${path}.`);
}
