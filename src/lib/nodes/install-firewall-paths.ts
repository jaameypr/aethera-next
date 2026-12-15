/**
 * The system paths a node's firewall touches, in one place. Each script the
 * installer writes out (its own firewall part, aethera-firewall and
 * firewall-sync) puts the ones it uses into constants of its own, once each,
 * from here: the scripts cannot drift apart, and a test can move every one
 * of them under a temp folder.
 */
export const FIREWALL_PATHS = {
  /** ufw's rule files. */
  UFW_DIR: "/etc/ufw",
  /** ufw's defaults: IPV6, DEFAULT_INPUT_POLICY. */
  UFW_DEFAULTS: "/etc/default/ufw",
  /** Where the firewall's systemd units go. */
  UNIT_DIR: "/etc/systemd/system",
  /** Where firewall-sync goes. */
  LIB_DIR: "/usr/local/lib/aethera",
  /** Where aethera-firewall goes. */
  SBIN_DIR: "/usr/local/sbin",
  /** The firewall's state: the snapshot from before, its state, pending and the locks. */
  FW_STATE_DIR: "/var/lib/aethera/firewall",
  /** sshd's privilege separation folder, which sshd -T needs. */
  SSHD_RUN_DIR: "/run/sshd",
  /** sshd, where it is not on PATH. */
  SSHD_FALLBACK: "/usr/sbin/sshd",
  /** There when the kernel has IPv6, as ufw asks for it. */
  KERNEL_IPV6: "/proc/sys/net/ipv6",
  /** The kernel's process files, where --firewall looks for the SSH session it runs in, and the sync for dockerd's arguments. */
  PROC_DIR: "/proc",
  /** Docker's daemon settings, where the sync looks whether Docker's userland proxy is off. */
  DOCKER_DAEMON_JSON: "/etc/docker/daemon.json",
} as const;
