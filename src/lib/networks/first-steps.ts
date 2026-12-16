import { PUBLIC_ADDRESS_NAME } from "@/host/protocol/cloudnet";
import { LOCAL_PROXY_PORT_DEFAULT } from "@/host/rules/local-node";

/**
 * The console commands that make a network's first proxy and first lobby, in
 * their order: typed one by one into a new node's console, they end with a
 * lobby that players join through the proxy (run so on a real 4.0.0-RC17).
 *
 * What is not obvious in them:
 *   - the names: CloudNet's Bridge sends players from the group `Proxy` to the
 *     task `Lobby` unless it is told otherwise;
 *   - hostAddress is for the proxy alone. A lobby behind it takes the
 *     proxy's word for who a player is;
 *   - `template create` comes before `version installtemplate`. It puts
 *     CloudNet's own files into the new template: for the lobby a spigot.yml
 *     with `bungeecord: true`, without which the lobby turns everyone away who
 *     comes from the proxy. Once the template exists it changes nothing more;
 *   - the services start last, by minServiceCount. A version's download goes on
 *     after the command has answered, in the same loop of CloudNet that looks
 *     at minServiceCount, so such a service waits for it. One that is started
 *     by hand does not.
 *
 * Pure, and imported by client components.
 */
export const FIRST_STEPS = [
  {
    id: "proxy",
    steps: [
      { id: "proxyCreate", command: "tasks create Proxy VELOCITY" },
      { id: "proxyMemory", command: "tasks task Proxy set maxHeapMemory 256" },
      { id: "proxyAddress", command: `tasks task Proxy set hostAddress ${PUBLIC_ADDRESS_NAME}` },
      { id: "proxyTemplate", command: "template create local:Proxy/default VELOCITY" },
      { id: "proxyVersion", command: "version installtemplate local:Proxy/default velocity latest" },
    ],
  },
  {
    id: "lobby",
    steps: [
      { id: "lobbyCreate", command: "tasks create Lobby MINECRAFT_SERVER" },
      { id: "lobbyMemory", command: "tasks task Lobby set maxHeapMemory 1024" },
      { id: "lobbyTemplate", command: "template create local:Lobby/default MINECRAFT_SERVER" },
      { id: "lobbyVersion", command: "version installtemplate local:Lobby/default paper 26.1.2" },
    ],
  },
  {
    id: "start",
    steps: [
      { id: "lobbyStart", command: "tasks task Lobby set minServiceCount 1" },
      { id: "proxyStart", command: "tasks task Proxy set minServiceCount 1" },
    ],
  },
] as const;

export type FirstStepsPart = (typeof FIRST_STEPS)[number]["id"];
export type FirstStep = (typeof FIRST_STEPS)[number]["steps"][number]["id"];

/** For a node whose proxy port is not Minecraft's own (the install's --proxy-port): Velocity and BungeeCord start at 25565. */
export const PROXY_PORT_COMMAND = "tasks task Proxy set startPort <port>";

/** Where the only node is on the panel's own machine (#64): the port the panel's router looks for the proxy at, unless the install was given another. */
export const LOCAL_PROXY_PORT_COMMAND = `tasks task Proxy set startPort ${LOCAL_PROXY_PORT_DEFAULT}`;

/** Whether a network runs on the panel's own machine alone: with another node, players come in through the proxy there. */
export function onlyOnPanelMachine(nodes: readonly { local: boolean }[]): boolean {
  return nodes.length > 0 && nodes.every((node) => node.local);
}
