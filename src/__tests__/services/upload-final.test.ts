import { describe, it, expect, afterEach } from "vitest";
import { HostError } from "@/host/errors";
import { HttpError } from "@/lib/api/errors";
import { OrderError } from "@/lib/nodes/outbox";
import * as transfer from "@/lib/nodes/transfer";
import { SERVER_MOVING, SERVER_MOVING_MESSAGE } from "@/lib/services/server-move-gate";
import { isFinal, UploadRefused } from "@/lib/services/server-uploads.service";

// A hand-over that failed for good removes the staged upload; one that may
// succeed later keeps it for another finish. The rule, error by error.

afterEach(() => transfer.forgetTransfers());

/** The refusal a node gives when all its transfer slots are taken. */
function noRoom(): unknown {
  const node = "65f000000000000000000001";
  try {
    for (let i = 0; i <= transfer.TRANSFERS_PER_NODE; i++) transfer.sendToNode(node, new Uint8Array([i]));
  } catch (err) {
    return err;
  }
  throw new Error("The node took every transfer");
}

describe("whether a failed hand-over is final", () => {
  it.each<[string, () => unknown]>([
    ["a refusal of the upload itself", () => new UploadRefused("Server not found")],
    ["a name the host does not take", () => new HostError("INVALID_NAME", "Not a file name")],
    ["a path leading out of the server's folder", () => new HostError("OUTSIDE_SERVER_DIR", "Outside")],
    ["a server the host cannot name", () => new HostError("INVALID_SERVER_REF", "Not a server")],
    ["a file too large for the host", () => new HostError("TOO_LARGE", "Too large")],
    ["a refusal of the host", () => new HostError("REFUSED", "Not a plain file")],
  ])("is final for %s", (_what, error) => {
    expect(isFinal(error())).toBe(true);
  });

  it("is not final for a node with no free transfer slot, though that is a refusal", () => {
    const err = noRoom();

    expect(err).toMatchObject({ code: "REFUSED" });
    expect(transfer.isNoRoom(err)).toBe(true);
    expect(isFinal(err)).toBe(false);
  });

  it.each<[string, () => unknown]>([
    ["a host that cannot be reached", () => new HostError("HOST_UNREACHABLE", "The node cannot be reached")],
    ["a node with too many orders waiting", () => new HostError("HOST_UNREACHABLE", "The node has too many orders waiting")],
    ["an order refused as busy", () => new OrderError("Too many orders wait for this node", "BUSY")],
    ["an order that timed out", () => new OrderError("The node did not answer in time", "TIMEOUT")],
    ["a timeout", () => new DOMException("The operation timed out", "TimeoutError")],
    ["a server being moved", () => new HttpError(409, SERVER_MOVING_MESSAGE, SERVER_MOVING)],
    ["an error the panel does not know", () => new Error("Something else")],
    ["something that is no error", () => "nothing"],
  ])("is not final for %s", (_what, error) => {
    expect(isFinal(error())).toBe(false);
  });
});
