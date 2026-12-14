import { main } from "./main";

/**
 * Where the CloudNet runner's single executable starts
 * (scripts/build-cloudnet-runner.mjs): it runs main() unconditionally, since
 * a `require.main === module` check need not hold inside a single
 * executable. main.ts itself starts nothing, so tests import it freely.
 */
main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`[aethera] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
