import { onlyOnPanelMachine } from "@/lib/networks/first-steps";
import { getNetworkState } from "@/lib/networks/network-state";
import { isEmpty } from "./diagram/model";
import { NetworkFirstSteps } from "./network-first-steps";

/**
 * The first steps beside the console of a network that has neither a game
 * mode nor a service yet, as on its overview: with a task the steps would
 * fail. Only for a state that was really read: a node that does not answer is no
 * empty network. For a Suspense, as the first read waits for the node.
 */
export async function FirstStepsWhenEmpty({ networkId, networkKey }: { networkId: string; networkKey: string }) {
  const state = await getNetworkState(networkId);
  if (!isEmpty(state) || state.stale || state.problem !== null) return null;
  return (
    <div className="xl:w-[26rem] xl:shrink-0">
      <NetworkFirstSteps networkKey={networkKey} canUseConsole local={onlyOnPanelMachine(state.nodes)} />
    </div>
  );
}
