import { describe, it, expect } from "vitest";
import { CUT_DEPTH_MAX, JsonCut, PROPERTY_MAX_BYTES, TooLarge } from "@/host/cloudnet/json-cut";
import { KEPT_PROPERTIES, leftOutOf, RELAY_BODY_MAX } from "@/host/protocol/cloudnet";
import { bridgeSpeaks, parseClusterNodes, parsePlayers, parseServices, parseTasks } from "@/lib/networks/cloudnet-parse";
import recorded from "../networks/fixtures/cloudnet-rc17.json";

// CloudNet's answers, cut down while they come in: what plugins put into them
// is not held, however much it is, and what the panel reads stays.

const CONFIGURATION = leftOutOf("GET", "/api/v3/service")!;

function cut(json: string | Uint8Array, o: { size?: number; max?: number; without?: ReadonlySet<string> } = {}): string {
  const bytes = typeof json === "string" ? Buffer.from(json) : json;
  const size = o.size ?? 64 * 1024;
  const it = new JsonCut({ without: o.without ?? CONFIGURATION, properties: KEPT_PROPERTIES, max: o.max ?? RELAY_BODY_MAX });
  for (let i = 0; i < bytes.length; i += size) it.take(bytes.subarray(i, i + size));
  return it.end();
}

describe("an answer cut down while it comes in", () => {
  it("is the same however it is cut into pieces", () => {
    const said = {
      services: [
        { name: 'a "quoted" \\ {name}, ünï 😀', environmentVariables: { P: "}]\\\"" }, n: -1.5e3, none: null, yes: true, empty: {}, list: [[], [1, 2], "x"] },
        { threads: [[[{}]]], last: 1 },
        { first: 1, jvmOptions: "x", configuration: { includes: 7 } },
      ],
      processParameters: [],
    };
    const left = {
      services: [
        { name: 'a "quoted" \\ {name}, ünï 😀', n: -1.5e3, none: null, yes: true, empty: {}, list: [[], [1, 2], "x"] },
        { last: 1 },
        { first: 1, configuration: {} },
      ],
    };
    for (const text of [JSON.stringify(said), JSON.stringify(said, null, 2)]) {
      for (const size of [1, 2, 3, 7, 1024]) expect(JSON.parse(cut(text, { size })), `${size}`).toEqual(left);
    }
  });

  it("leaves a field out by its name, however that is written", () => {
    expect(cut('{"environment\\u0056ariables":{"P":"s3cret"},"\\u006avmOptions":["s3cret"],"threads" :1,"a":1}')).toBe('{"a":1}');
    expect(cut('{"environmentVariables":1,"environmentVariables":"s3cret"}')).toBe("{}");
    // One longer than any it knows is not looked at, and stays away.
    expect(cut(`{"${"x".repeat(PROPERTY_MAX_BYTES + 1)}":"s3cret","a":1}`, { size: 100 })).toBe('{"a":1}');
  });

  it("lets of what a plugin says only single values on, of the names the panel reads", () => {
    const properties = { Online: true, Motd: "Hi", State: [["x"]], Extra: { a: 1 }, "Online-Count": 3, Own: "x", properties: { Motd: "x" } };
    expect(JSON.parse(cut(JSON.stringify({ properties, port: 1 })))).toEqual({ properties: { Online: true, Motd: "Hi", "Online-Count": 3 }, port: 1 });
    for (const odd of ["[[]]", "7", '"x"', "null"]) expect(cut(`{"properties":${odd},"port":1}`), odd).toBe('{"port":1}');
    const motd = "x".repeat(PROPERTY_MAX_BYTES - 2);
    for (const size of [1000, 64 * 1024]) {
      expect(JSON.parse(cut(JSON.stringify({ properties: { Motd: motd } }), { size }))).toEqual({ properties: { Motd: motd } });
      expect(cut(JSON.stringify({ properties: { Motd: `${motd}x`, Online: true } }), { size })).toBe('{"properties":{"Online":true}}');
    }
  });

  it("can leave a field out of the answer alone, and let all that is in the others on", () => {
    const inner = { properties: { list: [{ a: 1 }] }, environmentVariables: { P: "x" } };
    const said = JSON.stringify({ properties: { Motd: "x".repeat(1000) }, configuration: inner, port: 1 });
    for (const size of [1, 64 * 1024]) {
      const it = new JsonCut({ without: new Set(), top: new Set(["properties"]), max: 200 });
      for (let i = 0; i < said.length; i += size) it.take(Buffer.from(said.slice(i, i + size)));
      expect(JSON.parse(it.end())).toEqual({ configuration: inner, port: 1 });
    }
  });

  it("takes any depth and size of what does not go on, and neither of what does", () => {
    const deep = (n: number) => `${"[".repeat(n)}${"]".repeat(n)}`;
    expect(cut(`{"properties":{"x":${deep(2_000_000)},"Online":true},"threads":${deep(1_000_000)},"a":1}`)).toBe('{"properties":{"Online":true},"a":1}');
    expect(cut(deep(CUT_DEPTH_MAX))).toBe(deep(CUT_DEPTH_MAX));
    expect(() => cut(deep(CUT_DEPTH_MAX + 1))).toThrow(TooLarge);
    expect(cut(JSON.stringify("x".repeat(98)), { max: 100 })).toHaveLength(100);
    expect(() => cut(JSON.stringify("x".repeat(99)), { max: 100 })).toThrow(TooLarge);
  });

  it("is nothing where it is no JSON, or only a part of one", () => {
    for (const text of [
      "", " ", "<html>", "{", "[", '{"a"', '{"a":', '{"a":1', '"x', "{]", "[}", '{"a" 1}', "{a:1}", "[1 2]", "1 2", "{}{}", "x", "[1]]", '{"a":1}x', '{"\\x":1}',
      'environmentVariables: "s3cret"',
    ]) {
      expect(cut(text), text).toBe("");
      expect(cut(text, { size: 1 }), text).toBe("");
    }
    expect(cut(" 12 ")).toBe("12");
    expect(cut("12")).toBe("12");
  });

  it("keeps all the panel reads of what CloudNet was recorded to say", () => {
    const players = leftOutOf("GET", "/api/v3/player/online")!;
    const services = { services: [...Object.values(recorded.services), ...recorded.withPlayer.services] };
    const again = (said: unknown, without = CONFIGURATION) => JSON.parse(cut(JSON.stringify(said), { without })) as unknown;
    for (const bridge of [true, false]) expect(parseServices(again(services), bridge)).toEqual(parseServices(services, bridge));
    expect(bridgeSpeaks(again(services))).toBe(true);
    expect(parseTasks(again(recorded.tasks))).toEqual(parseTasks(recorded.tasks));
    expect(parseClusterNodes(again(recorded.cluster))).toEqual(parseClusterNodes(recorded.cluster));
    expect(parsePlayers(again(recorded.players, players))).toEqual(parsePlayers(recorded.players));
  });
});

it("leaves room in an answer for a network of some hundred services", () => {
  const some = Object.values(recorded.services);
  const said = { services: Array.from({ length: 500 }, (_, i) => some[i % some.length]) };
  expect(cut(JSON.stringify(said)).length).toBeLessThan(RELAY_BODY_MAX);
});
