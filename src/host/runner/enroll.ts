import { sha256Hex } from "../protocol/codec";
import { generateKeyPair, isPublicKey, publicKeyOf, signBytes, verifyBytes } from "../protocol/keys";
import { isHostname, isNodeId, isPanelUrl, parseLocalClaim, RUNNER_ROUTES, statement, type LocalClaim, type NodeRole } from "../protocol/messages";
import { PanelClient } from "./client";
import { loadKey, loadState, saveState, storeKey, type RunnerState } from "./state";
import { RUNNER_VERSION } from "./version";

/**
 * Enrolls this machine as the node an install token was made for: makes the
 * runner's key pair (the private key stays here), proves it holds it, and
 * pins the key the panel answers with. A CloudNet runner names its role, so
 * the panel takes it only with a token made for a CloudNet node; a servers
 * runner names none, and sends what every runner before roles sent.
 */
export async function enroll(options: {
  panelUrl: string;
  token: string;
  stateDir: string;
  fetch?: typeof fetch;
  hostname?: string;
  /** What this runner is for; "servers" when none is named. */
  role?: NodeRole;
  /** A CloudNet runner on the panel's own machine: its proof, its ports and its memory. */
  local?: LocalClaim;
}): Promise<RunnerState> {
  const panelUrl = options.panelUrl.replace(/\/+$/, "");
  if (!isPanelUrl(panelUrl)) throw new Error("The panel's address must be https (and nothing but an address)");
  if (!/^[A-Za-z0-9_-]{43}$/.test(options.token)) throw new Error("Not an install token");
  if (await loadState(options.stateDir)) {
    throw new Error("This runner is enrolled already. Remove its volume to enroll it as a new node.");
  }

  // A key left by an enrollment that failed is used again: it was never bound.
  let privateKeyPem = await loadKey(options.stateDir);
  let publicKey: string;
  if (privateKeyPem) {
    publicKey = publicKeyOf(privateKeyPem);
  } else {
    const pair = generateKeyPair();
    await storeKey(options.stateDir, pair.privateKeyPem);
    privateKeyPem = pair.privateKeyPem;
    publicKey = pair.publicKey;
  }

  const client = new PanelClient(panelUrl, options.fetch);
  const answer = (await client.json(
    RUNNER_ROUTES.enroll,
    {
      token: options.token,
      publicKey,
      proof: signBytes(privateKeyPem, statement("enroll", sha256Hex(options.token), publicKey)),
      runnerVersion: RUNNER_VERSION,
      // A name the panel would refuse is left out rather than fail the enrollment.
      ...(isHostname(options.hostname) ? { hostname: options.hostname } : {}),
      ...(options.role === "cloudnet" ? { role: "cloudnet" } : {}),
      ...(options.role === "cloudnet" && options.local ? { local: parseLocalClaim(options.local) } : {}),
    },
    { auth: false },
  )) as Record<string, unknown>;

  const { nodeId, nodeName, panelPublicKey, panelId, generation, issuedAt, signature } = answer;
  if (
    !isNodeId(nodeId) ||
    typeof nodeName !== "string" ||
    !isPublicKey(panelPublicKey) ||
    typeof panelId !== "string" ||
    !Number.isSafeInteger(generation) ||
    (generation as number) < 1 ||
    !Number.isSafeInteger(issuedAt) ||
    typeof signature !== "string"
  ) {
    throw new Error("The panel's answer to the enrollment is not well-formed");
  }
  const signed = statement("enrolled", nodeId, publicKey, generation as number, issuedAt as number);
  if (!verifyBytes(panelPublicKey, signed, signature)) {
    throw new Error("The panel's answer to the enrollment is not signed with its key");
  }

  const state: RunnerState = {
    nodeId,
    nodeName,
    panelUrl,
    panelPublicKey,
    panelId,
    highestGeneration: generation as number,
    enrolledAt: new Date().toISOString(),
    // The address it enrolled with counts as the panel's last announcement.
    lastAnnouncement: { generation: generation as number, issuedAt: issuedAt as number },
  };
  await saveState(options.stateDir, state);
  return state;
}
