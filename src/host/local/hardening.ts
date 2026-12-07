/**
 * AETHERA_SERVER_HARDENING: whether a server's container is created with
 * fewer rights. Off unless it is `true` or `1`; it has not been proven yet
 * with every kind of server the itzg image runs.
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
