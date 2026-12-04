// Thin client for the NoctHost REST API (https://nocthost.com/openapi.json).
// No vscode imports here, so it can be unit-tested with node:test.

export const DEFAULT_API_URL = "https://api.nocthost.com/v1";
export const DEFAULT_TIMEOUT_MS = 20_000;

export type ServerStatus =
  | "PROVISIONING"
  | "ACTIVE"
  | "STOPPED"
  | "SUSPENDED"
  | "ARCHIVED"
  | "DESTROYING"
  | "DESTROYED"
  | "ERROR";

export interface Server {
  id: string;
  label: string;
  status: ServerStatus;
  provider: string;
  region: string;
  plan: string;
  image?: string | null;
  ipv4: string | null;
  ipv6?: string | null;
  /** NoctHost Cloud without a public IPv4: SSH goes through a port on the node's shared address. */
  nat?: { ipv4?: string; host?: string; sshPort: number; portStart?: number; portCount?: number } | null;
  hourlyPrice: string;
  accessType?: "ssh" | "rdp";
  billingCycle?: string;
  monthlyPrice?: string;
}

export interface Billing {
  balance: string;
  hourlySpend: string;
}

export class ApiError extends Error {
  constructor(
    message: string,
    /** HTTP status; 0 for network errors and timeouts. */
    readonly status: number,
    /** API error code (e.g. not_found, rate_limited) or a client code (timeout, network_error). */
    readonly code?: string,
    readonly details?: unknown,
    readonly requestId?: string,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

type FetchFn = typeof fetch;

export interface ClientOptions {
  fetchFn?: FetchFn;
  /** Extension version for User-Agent and X-NoctHost-Client. */
  version?: string;
  timeoutMs?: number;
}

export class NoctHostClient {
  private readonly fetchFn: FetchFn;
  private readonly version: string;
  private readonly timeoutMs: number;

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    opts: ClientOptions | FetchFn = {},
  ) {
    const o: ClientOptions = typeof opts === "function" ? { fetchFn: opts } : opts;
    this.fetchFn = o.fetchFn ?? fetch;
    this.version = o.version ?? "0.0.0";
    this.timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    let res: Response;
    let text: string;
    try {
      res = await this.fetchFn(this.baseUrl.replace(/\/+$/, "") + path, {
        method,
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          "User-Agent": `vscode-nocthost/${this.version}`,
          "X-NoctHost-Client": `vscode/${this.version}`,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
      text = await res.text();
    } catch (e) {
      if (ctrl.signal.aborted) {
        throw new ApiError(`The NoctHost API did not answer within ${Math.round(this.timeoutMs / 1000)} s.`, 0, "timeout");
      }
      throw new ApiError(`Could not reach the NoctHost API: ${e instanceof Error ? e.message : String(e)}`, 0, "network_error");
    } finally {
      clearTimeout(timer);
    }
    let data: unknown = undefined;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = undefined;
    }
    if (!res.ok) {
      const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
      throw new ApiError(
        errorMessage(res.status, data),
        res.status,
        typeof d.code === "string" ? d.code : undefined,
        d.details,
        res.headers.get("x-request-id") ?? undefined,
        data ?? text,
      );
    }
    return data as T;
  }

  async listServers(): Promise<Server[]> {
    const r = await this.request<{ servers?: Server[] }>("GET", "/servers");
    return (r?.servers ?? []).filter((s) => s.status !== "DESTROYED");
  }

  async billing(): Promise<Billing> {
    return this.request<Billing>("GET", "/billing");
  }

  async reboot(id: string): Promise<void> {
    await this.request("POST", `/servers/${encodeURIComponent(id)}/reboot`);
  }

  async stop(id: string): Promise<void> {
    await this.request("POST", `/servers/${encodeURIComponent(id)}/stop`);
  }

  async start(id: string): Promise<void> {
    await this.request("POST", `/servers/${encodeURIComponent(id)}/start`);
  }

  async destroy(id: string): Promise<void> {
    await this.request("DELETE", `/servers/${encodeURIComponent(id)}`);
  }
}

/** Human text from any error shape the API returns ({error}, {error, code, details}, Fastify {statusCode, error, message}). */
export function apiErrorText(data: unknown): string {
  if (!data || typeof data !== "object") return "";
  const d = data as { error?: unknown; message?: unknown; code?: unknown; statusCode?: unknown };
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  if (str(d.code)) return str(d.error) || str(d.message);
  if (typeof d.statusCode === "number" && str(d.message)) return str(d.message);
  return str(d.error) || str(d.message);
}

export function errorMessage(status: number, data: unknown): string {
  const raw = apiErrorText(data);
  if (status === 401) return "The API key was rejected. Set a new key from Profile, API keys in the dashboard.";
  if (status === 429) return "Too many requests. Try again in a minute.";
  return raw || `Request failed (HTTP ${status}).`;
}

/** Context value for tree items: drives which menu entries are shown. */
export function contextValueFor(s: Server): string {
  const state =
    s.status === "ACTIVE" ? "active" : s.status === "STOPPED" ? "stopped" : s.status.toLowerCase();
  const access = s.accessType === "rdp" ? "rdp" : "ssh";
  return `server-${state}-${access}`;
}

export function priceLabel(s: Server): string {
  if (s.billingCycle && s.monthlyPrice && Number(s.monthlyPrice) > 0) {
    return `$${Number(s.monthlyPrice).toFixed(2)}/mo`;
  }
  const h = Number(s.hourlyPrice);
  if (!Number.isFinite(h) || h <= 0) return "";
  return `$${h < 0.1 ? h.toFixed(3) : h.toFixed(2)}/h`;
}

export interface SshTarget {
  host: string;
  port: number;
  /** What "Copy address" puts on the clipboard. */
  address: string;
  kind: "ipv4" | "nat" | "ipv6";
}

const IP_RE = /^[0-9a-f:.]+$/i;

/** Where to SSH: public IPv4, else the NoctHost Cloud NAT port, else IPv6. */
export function sshTarget(s: Server): SshTarget | undefined {
  if (s.ipv4) return { host: s.ipv4, port: 22, address: s.ipv4, kind: "ipv4" };
  const natHost = s.nat?.ipv4 || s.nat?.host;
  const natPort = Number(s.nat?.sshPort);
  if (natHost && Number.isInteger(natPort) && natPort > 0 && natPort < 65536) {
    return { host: natHost, port: natPort, address: `${natHost}:${natPort}`, kind: "nat" };
  }
  if (s.ipv6) return { host: s.ipv6, port: 22, address: s.ipv6, kind: "ipv6" };
  return undefined;
}

export function sshCommand(user: string, ip: string, port = 22): string {
  const safeUser = /^[a-z_][a-z0-9_-]{0,31}$/i.test(user) ? user : "root";
  if (!IP_RE.test(ip)) throw new Error("Invalid IP address");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid SSH port");
  return port === 22 ? `ssh ${safeUser}@${ip}` : `ssh -p ${port} ${safeUser}@${ip}`;
}

export interface ResolvedApiUrl {
  url: string;
  /** Set when the configured value was refused and the default is used instead. */
  warning?: string;
}

/**
 * Validate the configured API URL. Only https is accepted (http only for localhost
 * during development). A bare host without a path gets /v1 appended, so the old
 * default https://api.nocthost.com keeps working.
 */
export function resolveApiUrl(raw: string | undefined): ResolvedApiUrl {
  const value = (raw ?? "").trim();
  if (!value) return { url: DEFAULT_API_URL };
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return { url: DEFAULT_API_URL, warning: `nocthost.apiUrl "${value}" is not a valid URL, using ${DEFAULT_API_URL}.` };
  }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) {
    return { url: DEFAULT_API_URL, warning: `nocthost.apiUrl must use https://, using ${DEFAULT_API_URL}.` };
  }
  if (u.username || u.password || u.search || u.hash) {
    return { url: DEFAULT_API_URL, warning: `nocthost.apiUrl must not contain credentials, a query or a fragment, using ${DEFAULT_API_URL}.` };
  }
  let path = u.pathname.replace(/\/+$/, "");
  if (!path) path = "/v1";
  return { url: `${u.protocol}//${u.host}${path}` };
}
