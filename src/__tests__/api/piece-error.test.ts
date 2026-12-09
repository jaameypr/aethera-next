import { describe, it, expect } from "vitest";
import { TooManyUploadsError } from "@/host/errors";
import { pieceError } from "@/lib/api/upload-pieces";

describe("pieceError", () => {
  it("answers a user with too many uploads open with 429", async () => {
    const res = pieceError(new TooManyUploadsError(3));
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      error: "You have 3 uploads open already; wait until one has finished",
      code: "UPLOADS_OPEN",
    });
  });
});
