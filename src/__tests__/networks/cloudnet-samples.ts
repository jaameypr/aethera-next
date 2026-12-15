/**
 * Answers of CloudNet 4.0.0-RC17 with module-rest 0.5.1, as its source
 * writes them (the fields the panel does not read included, the secret ones
 * too): for the tests of the parser and of the state.
 */

type Obj = Record<string, unknown>;

export const SECRET = "s3cret-in-the-answer";
export const PLAYER_IP = "203.0.113.77";
const hex = (n: number) => n.toString(16).padStart(12, "0");
export const serviceUuid = (n: number) => `aaaaaaaa-0000-4000-8000-${hex(n)}`;
export const playerUuid = (n: number) => `bbbbbbbb-0000-4000-8000-${hex(n)}`;

const ENVIRONMENTS: Record<string, Obj> = {
  VELOCITY: { isJavaProxy: true },
  MINECRAFT_SERVER: { isJavaServer: true },
};

interface ServiceOptions {
  number?: number;
  environment?: string;
  node?: string;
  isStatic?: boolean;
  autoDeleteOnStop?: boolean;
  lifeCycle?: string;
  pid?: number;
  connectedTime?: number;
  port?: number;
  properties?: Obj;
}

export function serviceId(task: string, o: ServiceOptions = {}): Obj {
  const environment = o.environment ?? "MINECRAFT_SERVER";
  const number = o.number ?? 1;
  return {
    taskName: task,
    nameSplitter: "-",
    allowedNodes: [],
    uniqueId: serviceUuid(task.length * 1000 + number),
    taskServiceId: number,
    nodeUniqueId: o.node ?? "Node-1",
    environmentName: environment,
    environment: { name: environment, defaultServiceStartPort: 25565, defaultProcessArguments: [], properties: ENVIRONMENTS[environment] ?? {} },
  };
}

/** A service that runs, with the properties of the Bridge module's plugin unless others are given. */
export function saidService(task: string, o: ServiceOptions = {}): Obj {
  return {
    creationTime: 1_797_000_000_000,
    address: { host: "10.1.2.3", port: o.port ?? 44955 },
    processSnapshot: {
      pid: o.pid ?? 4242,
      cpuUsage: 0.1234,
      systemCpuUsage: 0.5,
      maxHeapMemory: 536_870_912,
      heapUsageMemory: 134_217_728,
      noHeapUsageMemory: 1,
      unloadedClassCount: 0,
      totalLoadedClassCount: 1,
      currentLoadedClassCount: 1,
      threads: [{ id: 1, priority: 5, daemon: false, name: "main", threadState: "RUNNABLE" }],
    },
    configuration: {
      serviceId: serviceId(task, o),
      processConfig: {
        environment: o.environment ?? "MINECRAFT_SERVER",
        maxHeapMemorySize: 512,
        jvmOptions: [`-Dpassword=${SECRET}`],
        processParameters: [SECRET],
        environmentVariables: { DB_PASSWORD: SECRET },
      },
      port: o.port ?? 44955,
      runtime: "jvm",
      hostAddress: "10.1.2.3",
      autoDeleteOnStop: o.autoDeleteOnStop ?? true,
      staticService: o.isStatic ?? false,
      groups: ["Games"],
      includes: [{ url: `https://user:${SECRET}@example.com/x.jar`, destination: "plugins/x.jar" }],
      properties: {},
    },
    connectedTime: o.connectedTime ?? 1_797_000_005_000,
    lifeCycle: o.lifeCycle ?? "RUNNING",
    properties: o.properties ?? {
      Online: true,
      Motd: "A Minecraft Server",
      Extra: "",
      State: "LOBBY",
      "Online-Count": 2,
      "Max-Players": 20,
      Players: [],
    },
  };
}

export function saidTask(name: string, over: Obj = {}): Obj {
  return {
    name,
    runtime: "jvm",
    nameSplitter: "-",
    maintenance: false,
    autoDeleteOnStop: true,
    staticServices: false,
    groups: ["Games"],
    associatedNodes: [],
    processConfiguration: {
      environment: "MINECRAFT_SERVER",
      maxHeapMemorySize: 512,
      jvmOptions: [`-Dpassword=${SECRET}`],
      processParameters: [],
      environmentVariables: { DB_PASSWORD: SECRET },
    },
    startPort: 44955,
    minServiceCount: 1,
    includes: [{ url: `https://user:${SECRET}@example.com/x.jar`, destination: "plugins/x.jar" }],
    properties: {},
    ...over,
  };
}

/** `at`: when it wrote its snapshot, which a running one does every second. `away`: as the others say it of one whose process has ended. */
export function saidNode(uniqueId: string, o: { self?: boolean; drain?: boolean; away?: boolean; at?: number } = {}): Obj {
  const node = { uniqueId, listeners: [{ host: "10.99.0.1", port: 1410 }], properties: { key: SECRET } };
  return {
    node,
    state: o.away ? "UNAVAILABLE" : "READY",
    head: o.self ?? false,
    local: o.self ?? false,
    nodeInfoSnapshot: o.away ? null : { creationTime: o.at ?? Date.now(), drain: o.drain ?? false, node, currentServicesCount: 3, modules: [], properties: {} },
  };
}

export function saidPlayer(n: number, name: string, proxy: Obj, server: Obj | null, over: Obj = {}): Obj {
  const through = {
    uniqueId: playerUuid(n),
    name,
    xBoxId: null,
    version: 767,
    address: { host: PLAYER_IP, port: 51000 },
    listener: { host: "10.1.2.3", port: 25565 },
    onlineMode: true,
    networkService: { groups: [], serviceId: proxy },
  };
  return {
    networkPlayerProxyInfo: through,
    loginService: { groups: [], serviceId: proxy },
    connectedService: server ? { groups: [], serviceId: server } : null,
    networkPlayerServerInfo: null,
    onlineProperties: {},
    name,
    firstLoginTimeMillis: 1_790_000_000_000,
    lastLoginTimeMillis: 1_797_000_100_000,
    lastNetworkPlayerProxyInfo: through,
    properties: {},
    ...over,
  };
}
