// Cleanup that must run even when a run fails or is interrupted (#108/#109):
// a browser the tool launched, a temporary profile, or a tab it opened in the
// maintainer's own browser must never outlive the command that opened it.
//
// The steps that need this are registered while they run, so a Ctrl-C, a
// closed terminal, or an unexpected throw still closes the tab and removes the
// profile instead of leaving a stray browser behind.

const callbacks = new Set();
let pending;

/**
 * Registers `callback` to run once when the process cleans up, and returns a
 * function that unregisters it after the normal cleanup path has run.
 */
export function registerCleanup(callback) {
  callbacks.add(callback);
  return () => callbacks.delete(callback);
}

/**
 * Runs every registered callback once, newest first. A failing callback does
 * not stop the others; the failures are returned so the caller can report
 * them. Calling it again returns the same result instead of running twice.
 */
export function runCleanup() {
  pending ??= (async () => {
    const failures = [];
    for (const callback of [...callbacks].reverse()) {
      callbacks.delete(callback);
      try {
        await callback();
      } catch (error) {
        failures.push(error);
      }
    }
    return failures;
  })();
  return pending;
}

/** Signal name and the conventional exit code for it. */
export const CLEANUP_SIGNALS = Object.freeze([
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
]);

/**
 * Runs the registered cleanup before the process exits on Ctrl-C, a kill, or
 * a closed terminal, then exits with the conventional signal code. `on` and
 * `exit` are injectable for tests.
 */
export function installSignalCleanup({
  on = process.on.bind(process),
  exit = process.exit.bind(process),
  log = (message) => console.error(message),
  signals = CLEANUP_SIGNALS,
} = {}) {
  for (const [signal, code] of signals) {
    on(signal, () => {
      runCleanup()
        .then((failures) => {
          for (const failure of failures) {
            log(`warning: cleanup failed: ${failure.message}`);
          }
        })
        .finally(() => exit(code));
    });
  }
}

/** Test helper: forget the cached run so a later test starts clean. */
export function resetCleanup() {
  callbacks.clear();
  pending = undefined;
}
