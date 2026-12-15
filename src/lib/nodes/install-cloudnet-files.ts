/**
 * The install script's part for the files and backups of static services: the
 * files helper's units and the folder of the backups. The install writes
 * them, and `--role cloudnet --update` adds them to a node from before there
 * were any: the update the panel orders replaces the runner alone.
 *
 * The files helper runs as `cloudnet`, whose files those are. Everything in a
 * service's folder is written by its plugins, so whoever works on it must be
 * worth no more to them than what they are already: not root, and not the
 * runner, which holds the panel's key. The runner opens the socket, systemd
 * starts one helper for each connection, and CloudNet itself may not open it.
 */
export const CLOUDNET_FILES_FUNCTIONS = `# ── The files and backups of static services ────────────────────────────────

# The backups: the runner's alone, outside CloudNet's folder, and beside the
# runner's own, so that an uninstall takes its key and they stay.
CN_BACKUPS=/var/lib/aethera/cloudnet-backups
CN_FILES_SOCKET=/run/aethera-cloudnet-files.sock

# The folder of the backups and the files helper's two units.
cn_files_units() {
  mkdir -p "\${CN_BACKUPS%/*}" && install -d -m 0700 -o aethera-runner -g aethera-runner "$CN_BACKUPS" || fail "$CN_FAILED"
  cn_unit aethera-cloudnet-files.socket <<AETHERA_UNIT
[Unit]
Description=Aethera CloudNet files helper socket

[Socket]
ListenStream=$CN_FILES_SOCKET
SocketUser=root
SocketGroup=aethera-runner
SocketMode=0660
Accept=yes
MaxConnections=16

[Install]
WantedBy=sockets.target
AETHERA_UNIT
  cn_unit aethera-cloudnet-files@.service <<AETHERA_UNIT
[Unit]
Description=Aethera CloudNet files helper
CollectMode=inactive-or-failed

[Service]
Type=simple
User=cloudnet
Group=cloudnet
ExecStart=$CN_BIN/aethera-runner files %i
StandardInput=socket
StandardOutput=socket
StandardError=journal
RuntimeMaxSec=86400
UMask=0022
MemoryMax=256M
TasksMax=64
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=$CN_DIR
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
PrivateNetwork=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
CapabilityBoundingSet=
AmbientCapabilities=
RestrictAddressFamilies=AF_UNIX
SystemCallArchitectures=native
SystemCallFilter=@system-service
InaccessiblePaths=-/var/run/docker.sock -$DOCKER_SOCKET -$CN_BACKUPS
AETHERA_UNIT
}

# Whether the node lacks them: one from before there were any.
cn_files_missing() {
  [ ! -f "$UNIT_DIR/aethera-cloudnet-files.socket" ] || [ ! -f "$UNIT_DIR/aethera-cloudnet-files@.service" ] || [ ! -d "$CN_BACKUPS" ]
}

# Adds a path ($3) to the line $2 of the unit $1, as the install wrote it.
# A unit the owner changed stays as it is, and is named.
cn_unit_path() {
  cn_unit_file=$UNIT_DIR/$1
  grep -q "^\${2%%=*}=.*$CN_BACKUPS" "$cn_unit_file" && return 0
  if grep -qxF -- "$2" "$cn_unit_file"; then
    awk -v line="$2" -v add=" $3" '$0 == line { $0 = $0 add } { print }' "$cn_unit_file" > "$CN_TMP/unit" &&
      cn_unit "$1" < "$CN_TMP/unit" || fail "$CN_FAILED"
  else
    say "$cn_unit_file is not as the install wrote it, so it stays as it is. Add this line to its [Service] part: \${2%%=*}=$3"
  fi
}

# A node from before there were any gets them. CloudNet keeps running: what
# its unit says is from its next start on, and the folder's owner keeps it
# out until then.
cn_files_add() {
  cn_files_units
  cn_unit_path aethera-runner.service "ReadWritePaths=$CN_STATE" "-$CN_BACKUPS"
  cn_unit_path cloudnet.service "InaccessiblePaths=-/var/run/docker.sock -$DOCKER_SOCKET -$CN_STATE" "-$CN_BACKUPS"
  systemctl daemon-reload && systemctl enable --now aethera-cloudnet-files.socket >/dev/null 2>&1 ||
    fail "The files helper's socket did not start (journalctl -u aethera-cloudnet-files.socket). $CN_FAILED"
}

# The same on a node whose runner is this panel's already, as after an update
# the panel ordered: the runner only starts again, to get at its folder.
cn_units_update() {
  CN_FAILED="This node still lacks units this panel needs: the files and backups of static services may not work on it."
  umask 022
  trap 'cn_update_undo' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  CN_TMP=$(mktemp -d) || fail "$CN_FAILED"
  cn_update_lock
  cn_cloudnet_renew
  cn_files_add
  systemctl restart aethera-runner.service || fail "The runner did not start again (journalctl -u aethera-runner). $CN_FAILED"
  trap - EXIT INT TERM HUP
  rm -f "$CN_HELPER_STATE/update.lock"
  rm -rf "$CN_TMP"
  say "Done: the runner is this panel's already ($CN_RUNNER_VERSION), and the node has now the units it lacked."
}
`;
