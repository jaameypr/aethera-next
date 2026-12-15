// What the panel asks of its own machine, done inside the stand-in's
// aethera-app container by the real host code (panel-host.ts bundles this
// file and runs it there): one verb per run, its answer as JSON on stdout.

import { defaultLocalHostDeps } from "@/host/local/deps";
import { createLocalHost, engineId, volumeLabel } from "@/host/local";
import type { RoutingWish } from "@/host/types";

const host = () => createLocalHost(defaultLocalHostDeps, { hostId: "local" });

async function stdin(): Promise<string> {
  let text = "";
  for await (const chunk of process.stdin) text += String(chunk);
  return text;
}

const VERBS: Record<string, (...args: string[]) => Promise<unknown>> = {
  "engine-id": async () => engineId(await defaultLocalHostDeps.docker.getDockerClient()),
  "volume-label": async (volume, label) => volumeLabel(await defaultLocalHostDeps.docker.getDockerClient(), volume, label),
  "port-check": async (port) => host().ports.check(Number(port)),
  "routing-apply": async () => host().routing.apply(JSON.parse(await stdin()) as RoutingWish),
  "routing-status": async () => host().routing.status(),
};

async function main(): Promise<void> {
  const [verb, ...args] = process.argv.slice(2);
  const ask = VERBS[verb];
  if (!ask) throw new Error(`Unknown verb: ${verb}`);
  const answer = await ask(...args);
  process.stdout.write(`${JSON.stringify(answer ?? null)}\n`, () => process.exit(0));
}

main().catch((err: unknown) => {
  process.stderr.write(`${(err as { code?: string }).code ?? ""} ${err instanceof Error ? err.message : String(err)}\n`, () => process.exit(1));
});
