import { describe, it, expect } from "vitest";
import { HostError } from "@/host/errors";
import {
  KICK_REASON_MAX,
  PLAYER_ID,
  kickReasonProblem,
  parseRestCall,
  playerKickPath,
  playerSendPath,
  relayCallProblem,
} from "@/host/protocol/cloudnet";
import { ProtocolError } from "@/host/protocol/check";

// The relay's pairs for the Bridge's player endpoints (#62): the player in
// the path is a UUID in checked form, a kick's body is one plain reason, a
// send names its server in the query and has no body.

const ID = "069a79f4-44e9-4726-a5be-fca90e38aaf5";
const thrownBy = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("Not thrown");
};
const kick = (body?: unknown, id = ID) => ({
  method: "POST",
  path: `/api/v3/player/online/${id}/kick`,
  query: {},
  ...(body === undefined ? {} : { body }),
});
const send = (query: Record<string, string>, body?: unknown, id = ID) => ({
  method: "POST",
  path: `/api/v3/player/online/${id}/connectService`,
  query,
  ...(body === undefined ? {} : { body }),
});

describe("a kick reason", () => {
  it("is one plain line of 1 to 100 characters", () => {
    for (const ok of ["Bitte nicht spammen", "AFK for too long", "x", "x".repeat(KICK_REASON_MAX), "Ärger – ok? (1/2)"]) {
      expect(kickReasonProblem(ok), ok).toBeNull();
    }
  });

  it.each([
    ["a number", 5],
    ["null", null],
    ["nothing", ""],
    ["blank", "   "],
    ["too long", "x".repeat(KICK_REASON_MAX + 1)],
    ["a second line", "bye\nop me"],
    ["a carriage return", "bye\rop me"],
    ["a tab", "a\tb"],
    ["a section sign colour", "\u00a7cRed"],
    ["an ampersand colour", "&cRed"],
    ["a json component", '{"text":"x","clickEvent":{"action":"run_command","value":"/op x"}}'],
    ["a json list", '["x"]'],
    ["a tag", "<red>x</red>"],
    ["a backslash", "a\\u00a7b"],
    ["a quote", 'say "hi"'],
    ["an invisible character", "a\u200bb"],
    ["a line separator", "a\u2028b"],
  ])("is refused with %s", (_what, reason) => {
    expect(kickReasonProblem(reason)).not.toBeNull();
  });
});

describe("the kick pair", () => {
  it("takes exactly { kickMessage } with a plain reason", () => {
    expect(parseRestCall(kick({ kickMessage: "Spam" }))).toEqual(kick({ kickMessage: "Spam" }));
    expect(relayCallProblem("POST", playerKickPath(ID))).toBeNull();
  });

  it.each([
    ["no body", undefined],
    ["an empty object", {}],
    ["another field", { kickMessage: "x", extra: 1 }],
    ["the wrong field", { reason: "x" }],
    ["a list", ["x"]],
    ["a text", "x"],
    ["a formatted reason", { kickMessage: "\u00a7cx" }],
    ["two lines", { kickMessage: "x\ny" }],
    ["a long reason", { kickMessage: "x".repeat(101) }],
  ])("refuses a body of %s, as a malformed call", (_what, body) => {
    const thrown = thrownBy(() => parseRestCall(kick(body)));
    expect(thrown).toBeInstanceOf(ProtocolError);
  });

  it("goes to a UUID in lower case with hyphens only", () => {
    expect(PLAYER_ID.test(ID)).toBe(true);
    for (const id of [
      ID.toUpperCase(), "Nobody", "../x", "a/b", `${ID}/x`, ID.slice(1), `${ID}\n`, "", "%2e%2e",
      "069a79f444e94726a5befca90e38aaf5", "069a79f4-44e9-4726-a5be-fca90e38aafz",
    ]) {
      expect(() => playerKickPath(id), JSON.stringify(id)).toThrow(ProtocolError);
      expect(() => playerSendPath(id), JSON.stringify(id)).toThrow(ProtocolError);
      const thrown = thrownBy(() => parseRestCall(kick({ kickMessage: "x" }, id)));
      expect((thrown as HostError).code, JSON.stringify(id)).toBe("PATH_REFUSED");
    }
  });

  it("is POST only", () => {
    for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
      expect(relayCallProblem(method, playerKickPath(ID)), method).not.toBeNull();
      expect(relayCallProblem(method, playerSendPath(ID)), method).not.toBeNull();
    }
  });
});

describe("the send pair", () => {
  it("takes the query target=<server> and no body", () => {
    expect(parseRestCall(send({ target: "Lobby-1" }))).toEqual(send({ target: "Lobby-1" }));
    expect(relayCallProblem("POST", playerSendPath(ID))).toBeNull();
  });

  it.each([
    ["no target", {}],
    ["another name", { server: "Lobby-1" }],
    ["a second entry", { target: "Lobby-1", type: "task" }],
    ["a path in the target", { target: "../x" }],
    ["a space", { target: "Lobby 1" }],
    ["an empty target", { target: "" }],
    ["a long target", { target: "x".repeat(65) }],
  ])("refuses %s in the query", (_what, query) => {
    expect(thrownBy(() => parseRestCall(send(query as Record<string, string>)))).toBeInstanceOf(ProtocolError);
  });

  it("refuses a body", () => {
    expect(thrownBy(() => parseRestCall(send({ target: "Lobby-1" }, { x: 1 })))).toBeInstanceOf(ProtocolError);
  });

  it("does not open the neighbours of the Bridge: command, chat, connect, connectFallback, the list's other calls", () => {
    for (const [method, path] of [
      ["POST", `/api/v3/player/online/${ID}/command`],
      ["POST", `/api/v3/player/online/${ID}/sendChat`],
      ["POST", `/api/v3/player/online/${ID}/connect`],
      ["POST", `/api/v3/player/online/${ID}/connectFallback`],
      ["POST", "/api/v3/player/online/Nobody/kick"],
    ]) {
      expect(relayCallProblem(method, path), path).not.toBeNull();
    }
  });
});
