// One Sauri at a time: a second launch shows the running one, and `Sauri --quit` asks it to stop its services and
// quit in order, as SIGTERM does on macOS and Linux (no other program can send a signal to a Windows GUI app).
export const QUIT_ARGUMENT = "--quit";

export const isQuitRequest = (argv: readonly string[]): boolean => argv.includes(QUIT_ARGUMENT);

export interface InstanceEvents {
  on(event: "second-instance", listener: (event: unknown, argv: string[]) => void): unknown;
}

export function onSecondInstance(app: InstanceEvents, actions: { show: () => void; quit: () => void }): void {
  app.on("second-instance", (_event, argv) => (isQuitRequest(argv) ? actions.quit() : actions.show()));
}
