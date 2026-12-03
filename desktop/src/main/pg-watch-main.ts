// Entry point of dist/pg-watch.cjs (see pg-watch.ts).
import { main } from "./pg-watch.ts";

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(`[pg-watch] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
