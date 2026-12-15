import { Suspense } from "react";
import { FirstStepsWhenEmpty } from "@/components/networks/first-steps-when-empty";
import { NetworkConsole } from "@/components/networks/network-console";
import { listNodesOfNetwork } from "@/lib/networks/network-nodes";
import { requireNetworkPage } from "@/lib/networks/page-guard";
import { checkPermission } from "@/lib/services/permission-check";

/**
 * The Console tab of a network (#57): the live console of its CloudNet node,
 * for those with network.node-console there (its owner and admins). The
 * stream and the command route check that again by themselves. Whether the
 * user may manage the panel's nodes is for the texts only: who may not is
 * told to ask, instead of being sent to a page they cannot open.
 *
 * A network without a service has the first steps beside its console, which
 * stays in view while one goes through them.
 */
export default async function ConsolePage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const { session, access } = await requireNetworkPage(key, "network.node-console");
  const [nodes, canManageNodes] = await Promise.all([
    listNodesOfNetwork(access.id),
    checkPermission(session.userId, "nodes.manage"),
  ]);
  const active = nodes.filter((n) => n.state === "active");
  return (
    <div className="flex flex-col gap-6 xl:flex-row xl:items-start">
      <div className="min-w-0 flex-1 xl:sticky xl:top-0">
        <NetworkConsole
          networkKey={access.key}
          nodes={active.map(({ id, name, online }) => ({ id, name, online }))}
          userId={session.userId}
          canManageNodes={canManageNodes}
        />
      </div>
      {active.some((n) => n.online) && (
        <Suspense fallback={null}>
          <FirstStepsWhenEmpty networkId={access.id} networkKey={access.key} />
        </Suspense>
      )}
    </div>
  );
}
