/**
 * AETHERA_SERVER_HARDENING: whether a server's container is created with
 * fewer rights. Off unless it is `true` or `1`. Tried with the real
 * itzg/minecraft-server image: vanilla, Paper with a plugin, a world made
 * without it and a folder owned by root all start, stop and keep their world.
 * It breaks the image's autopause (ENABLE_AUTOPAUSE, which a server's own
 * environment can set): its knockd gains NET_RAW through file capabilities,
 * which no-new-privileges refuses. So it stays off by default.
 *
 * On, the container gets no new privileges (a setuid program in it cannot
 * gain any) and keeps only the capabilities the image's start needs: it sets
 * the owner of the server's files (CHOWN, DAC_OVERRIDE, FOWNER), switches
 * from root to the server's user (SETUID, SETGID) and passes the stop signal
 * on (KILL). All other capabilities Docker gives a container are dropped.
 *
 * The panel reads it from its own environment for the servers on its machine;
 * a node's runner from its own, for the servers on that node. It applies to
 * containers created while it is on.
 */
export const SERVER_CAPABILITIES = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETUID", "SETGID", "KILL"] as const;

export function serverHardening(env: Record<string, string | undefined> = process.env): boolean {
  const value = env.AETHERA_SERVER_HARDENING?.trim().toLowerCase();
  return value === "true" || value === "1";
}

/** What the orchestrator turns into CapDrop, CapAdd and SecurityOpt of the container. */
export function hardenedSecurity(): { capDrop: string[]; capAdd: string[]; noNewPrivileges: true } {
  return { capDrop: ["ALL"], capAdd: [...SERVER_CAPABILITIES], noNewPrivileges: true };
}
