import { NODE_HEADER, RUNNER_ROUTES } from "../protocol/messages";
import { RUNNER_VERSION } from "./version";

/**
 * The runner's way to the panel: HTTPS to the address it enrolled with, until
 * it switches to another one of the panel's (runner.ts sets `panelUrl`), or
 * plain HTTP to the panel's address in its own Docker network
 * (INTERNAL_PANEL_URL). It follows no redirect (an address that sends it
 * elsewhere is not the panel's), and names itself, so a Cloudflare rule can
 * let it through.
 */

export class PanelError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The answer's JSON body, when it had one (a refusal's extra fields). */
    readonly body?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "PanelError";
  }
}

/**
 * The panel's word that this node is revoked: its 403 on a challenge, carrying
 * the panel's signature over (node id, this request's nonce). Only the panel
 * can say it; a proxy's 403, a 5xx or a network error never is this.
 */
export class NodeRevoked extends PanelError {
  constructor() {
    super("The panel says this node is revoked", 403);
    this.name = "NodeRevoked";
  }
}

export const USER_AGENT = `aethera-runner/${RUNNER_VERSION}`;

export interface Session {
  nodeId: string;
  token: string;
}

export class PanelClient {
  private session: Session | null = null;

  constructor(
    public panelUrl: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  setSession(session: Session | null): void {
    this.session = session;
  }

  private headers(auth: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
      "user-agent": USER_AGENT,
    };
    if (auth) {
      if (!this.session) throw new PanelError("No session", 401);
      headers.authorization = `Bearer ${this.session.token}`;
      headers[NODE_HEADER] = this.session.nodeId;
    }
    return headers;
  }

  /** A POST; the answer's body when it is 2xx, a PanelError otherwise. */
  async request(
    route: string,
    body: unknown,
    options: { auth?: boolean; signal?: AbortSignal; timeoutMs?: number; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 30_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await this.fetcher(`${this.panelUrl}${route}`, {
        method: "POST",
        headers: { ...this.headers(options.auth ?? true), ...options.headers },
        body: JSON.stringify(body),
        redirect: "error",
        signal,
      });
    } catch (err) {
      if (err instanceof PanelError) throw err;
      throw new PanelError(`The panel at ${this.panelUrl} cannot be reached: ${describe(err)}`, 0);
    }
    if (res.ok) return res;
    throw await refusal(res);
  }

  /**
   * One piece of a transfer: GET fetches it, PUT sends `body`, with its
   * length always given (a cut connection must not look like a short piece
   * that arrived). The answer when it is 2xx, a PanelError otherwise; one
   * that never came is status 0. The time given covers the answer's body.
   */
  async piece(
    method: "GET" | "PUT",
    transferId: string,
    index: number,
    options: { body?: Uint8Array; headers?: Record<string, string>; signal?: AbortSignal; timeoutMs: number },
  ): Promise<Response> {
    const timeout = AbortSignal.timeout(options.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const headers: Record<string, string> = {
      ...this.headers(true),
      ...options.headers,
      accept: "application/octet-stream, application/json",
    };
    const body = options.body ?? new Uint8Array(0);
    if (method === "PUT") {
      headers["content-type"] = "application/octet-stream";
      headers["content-length"] = String(body.byteLength);
    } else {
      delete headers["content-type"];
    }
    let res: Response;
    try {
      res = await this.fetcher(`${this.panelUrl}${RUNNER_ROUTES.bulk}/${transferId}/${index}`, {
        method,
        headers,
        ...(method === "PUT" ? { body: body as Uint8Array<ArrayBuffer> } : {}),
        redirect: "error",
        signal,
      });
    } catch (err) {
      if (err instanceof PanelError) throw err;
      throw new PanelError(`The panel at ${this.panelUrl} cannot be reached: ${describe(err)}`, 0);
    }
    if (res.ok) return res;
    throw await refusal(res);
  }

  async json(
    route: string,
    body: unknown,
    options: { auth?: boolean; signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<unknown> {
    const res = await this.request(route, body, options);
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new PanelError("The panel's answer is not JSON", res.status);
    }
  }
}

function describe(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: { code?: string; message?: string } }).cause;
    return cause?.code ?? cause?.message ?? err.message;
  }
  return String(err);
}

async function refusal(res: Response): Promise<PanelError> {
  const type = res.headers.get("content-type") ?? "";
  const text = (await res.text().catch(() => "")).slice(0, 2000);
  if (res.status === 403 && type.includes("text/html")) {
    return new PanelError(
      "The panel's address answered with a web page (403): a Cloudflare security setting probably blocks the runner. " +
        "Let requests to /api/runner/ through (for example a WAF skip rule for the user agent aethera-runner).",
      403,
    );
  }
  let message = `HTTP ${res.status}`;
  let body: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown> | null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed;
    if (typeof parsed?.error === "string") message = `${message}: ${parsed.error.slice(0, 200)}`;
  } catch {
    // not JSON: the status says enough
  }
  return new PanelError(`The panel refused: ${message}`, res.status, body);
}
