import { type App, loadApp } from "@server/app";

declare global {
  // the dev server evaluates this module again after an edit to anything it imports
  var typesenseApp: Promise<App> | undefined;
}

const stopped = (app: Promise<App> | undefined): Promise<void> =>
  app === undefined
    ? Promise.resolve()
    : app.then(
        (running) => running.stop(),
        () => undefined,
      );

// once per process. react-router-serve closes the http server on the same signals. the signal is
// sent again once the app stopped, and with no listener left node ends the process as it would have
if (globalThis.typesenseApp === undefined) {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      void stopped(globalThis.typesenseApp).finally(() => process.kill(process.pid, signal));
    });
  }
}

// the next app starts once the previous one has stopped. its recovery would drop the collection
// a build of the previous app still writes
const next = stopped(globalThis.typesenseApp)
  .then(() => loadApp(process.env))
  .then((loaded) => {
    if (loaded.isErr()) {
      throw new Error(loaded.error.message);
    }
    return loaded.value;
  });
globalThis.typesenseApp = next;

// a bad config file fails the server build's import, so the process stops at boot
export const app: App = await next;

// the startup steps run while the server answers
void app.start();
