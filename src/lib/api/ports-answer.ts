import { errorResponse } from "@/lib/api/errors";
import { OutcomeUnknown } from "@/lib/nodes/cloudnet.service";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * The answer for a failed port change or list on a CloudNet node: an unknown
 * outcome carries the ports the node said when it was asked again; anything
 * else is answered as every error is.
 */
export function portsFailure(error: unknown): Response {
  if (error instanceof OutcomeUnknown) {
    return Response.json(
      { error: error.message, code: error.code, outcome: "unknown", ports: error.ports },
      { status: error.statusCode, headers: NO_STORE },
    );
  }
  return errorResponse(error);
}
