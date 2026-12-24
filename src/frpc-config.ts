/**
 * Build an frpc TOML config file from a session payload.
 */
import type { IssueSessionRequest } from "./types.js";

export interface FrpcConfigInput {
  serverAddr: string;
  serverPort: number;
  token: string;
  /**
   * When true, emit an `frpc` Go-template environment variable reference
   * (`{{ .Envs.VIBE_FRPC_AUTH_TOKEN }}`) instead of serializing the raw
   * auth token into the TOML file on disk (BOFF-17643).
   */
  useEnvToken?: boolean;
  /**
   * Per-session opaque token sent to `frps` under top-level `[metadatas]`
   * so the server-plugin hook (`POST /api/internal/frps/hook`) can authorize
   * this exact tunnel session independently of the shared wire token
   * (BOFF-26435).
   */
  sessionToken?: string;
  /**
   * When true, emit an `frpc` Go-template environment variable reference
   * (`{{ .Envs.VIBE_FRPC_SESSION_TOKEN }}`) instead of serializing the raw
   * session token into the TOML file on disk (BOFF-26435, BOFF-17643).
   */
  useEnvSessionToken?: boolean;
  proxyName: string;
  protocol: "http" | "https" | "tcp" | "udp";
  localHost: string;
  localPort: number;
  /**
   * Wrap the frp control plane in TLS. Required when frps is configured
   * with `transport.tls.force = true` — the ACA + nginx SNI-stream
   * topology where frpc dials port 443 and the whole control connection
   * is TLS end-to-end. Defaults to false for legacy plain-TCP shards.
   */
  tlsEnable?: boolean;
  /**
   * Name the server certificate must match (BOFF-26435). Written as
   * `transport.tls.serverName`; defaults to `serverAddr` when TLS is on.
   */
  tlsServerName?: string;
  /**
   * CA file frpc verifies the server certificate against. frpc skips
   * verification when no CA file is set, so a TLS tunnel without one would
   * hand its tokens to any server that answers; the plugin always sets it.
   */
  trustedCaFile?: string;
  /**
   * Visitor sign-in for web and tcpmux proxies. The server's session hook
   * enforces the stored values whatever the client sends; the client sends
   * them too so frps asks for them even before the hook rewrites the proxy.
   * The password is only ever read from `VIBE_FRPC_HTTP_PASSWORD`.
   */
  httpUser?: string;
  /** Seconds between heartbeats; the server's session hook checks each one. */
  heartbeatIntervalSeconds?: number;
  managedHostname?: string;
  /**
   * Pre-computed subdomain prefix (e.g. `testing` for
   * `testing.vibetunnels.com` when frps `subDomainHost` is
   * `vibetunnels.com`). When set, the rendered proxy block uses
   * `subdomain = X` instead of including managedHostname under
   * `customDomains`. frps rejects custom domains that fall under its
   * own subdomain host with `custom domain ... should not belong to
   * subdomain host`.
   */
  subdomain?: string;
  customDomains?: string[];
  /**
   * tcpmux multiplexer mode. When set on a tcp-protocol tunnel, frpc
   * registers a `type = "tcpmux"` proxy with `multiplexer = "httpconnect"`
   * and the routing key is `customDomains[0]`. Clients reach the
   * tunnel by dialling the shard's tcpmux endpoint over TLS and
   * sending an HTTP CONNECT for that routing key. Required for raw
   * TCP support on the ACA topology (Azure LB only routes ports
   * 80/443, so we can't pre-allocate per-tunnel external TCP ports).
   */
  tcpmuxRoutingKey?: string;
}

// Reject anything that could break out of a TOML double-quoted string.
// TOML strings don't allow raw newlines or unescaped double-quotes; we
// refuse to generate a config rather than silently escape so frpc can
// never be instructed to talk to a different server or expose an
// attacker-chosen port on the developer's machine.
const TOML_SAFE_RE = /^[A-Za-z0-9._:/-]+$/;
const HTTP_USER_RE = /^[A-Za-z0-9._@-]{1,128}$/;
// A local file path goes into a TOML literal (single-quoted) string, which has
// no escapes: refuse quotes and control characters instead of escaping.
function isUnsafePath(path: string): boolean {
  for (const ch of path) {
    const code = ch.charCodeAt(0);
    if (ch === "'" || code < 0x20 || code === 0x7f) return true;
  }
  return path.length === 0;
}

/** Default heartbeat: the server refuses a revoked session at the next one. */
export const DEFAULT_HEARTBEAT_INTERVAL_SECONDS = 20;
const HOSTNAME_SAFE_RE = /^[A-Za-z0-9._*-]+$/;

function assertTomlSafe(label: string, value: string): void {
  if (!TOML_SAFE_RE.test(value)) {
    throw new Error(
      `vibe-plugin-tunnel-vibetunnels: invalid ${label} — must match [A-Za-z0-9._:/-]`,
    );
  }
}

function assertHostnameSafe(label: string, value: string): void {
  if (!HOSTNAME_SAFE_RE.test(value)) {
    throw new Error(
      `vibe-plugin-tunnel-vibetunnels: invalid ${label} — must be a valid hostname`,
    );
  }
}

/**
 * Render an frp >=0.52 TOML config. Uses tokens rather than OIDC.
 *
 * Domain handling:
 *  - HTTP/HTTPS proxies use `customDomains` (which can include both the
 *    managed subdomain and user custom domains).
 *  - TCP/UDP proxies do not support customDomains and expose a
 *    remotePort instead (not written here — the server allocates).
 */
export function buildFrpcConfig(input: FrpcConfigInput): string {
  // Validate every string that we interpolate into the TOML so a
  // maliciously-crafted control-plane payload (or a bug that forgets to
  // validate upstream) cannot TOML-inject additional directives.
  assertHostnameSafe("serverAddr", input.serverAddr);
  assertTomlSafe("token", input.token);
  if (input.sessionToken !== undefined) {
    assertTomlSafe("sessionToken", input.sessionToken);
  }
  if (input.tlsServerName !== undefined)
    assertHostnameSafe("tlsServerName", input.tlsServerName);
  if (input.trustedCaFile !== undefined && isUnsafePath(input.trustedCaFile)) {
    throw new Error(
      "vibe-plugin-tunnel-vibetunnels: invalid trustedCaFile path",
    );
  }
  if (input.httpUser !== undefined && !HTTP_USER_RE.test(input.httpUser)) {
    throw new Error(
      "vibe-plugin-tunnel-vibetunnels: invalid httpUser — use letters, digits and . _ @ -",
    );
  }
  const heartbeat =
    input.heartbeatIntervalSeconds ?? DEFAULT_HEARTBEAT_INTERVAL_SECONDS;
  if (!Number.isInteger(heartbeat) || heartbeat < 5 || heartbeat > 300) {
    throw new Error(
      "vibe-plugin-tunnel-vibetunnels: heartbeat interval must be 5-300 seconds",
    );
  }
  assertTomlSafe("proxyName", input.proxyName);
  assertHostnameSafe("localHost", input.localHost);
  if (input.managedHostname)
    assertHostnameSafe("managedHostname", input.managedHostname);
  for (const d of input.customDomains ?? [])
    assertHostnameSafe("customDomain", d);
  if (
    !Number.isFinite(input.serverPort) ||
    input.serverPort <= 0 ||
    input.serverPort > 65535
  ) {
    throw new Error("vibe-plugin-tunnel-vibetunnels: invalid serverPort");
  }
  if (
    !Number.isFinite(input.localPort) ||
    input.localPort <= 0 ||
    input.localPort > 65535
  ) {
    throw new Error("vibe-plugin-tunnel-vibetunnels: invalid localPort");
  }

  const lines: string[] = [];
  lines.push(`# Generated by @vibecontrols/vibe-plugin-tunnel-vibetunnels`);
  lines.push(`serverAddr = "${input.serverAddr}"`);
  lines.push(`serverPort = ${input.serverPort}`);
  lines.push("");
  lines.push("[auth]");
  lines.push(`method = "token"`);
  lines.push(
    input.useEnvToken
      ? `token = "{{ .Envs.VIBE_FRPC_AUTH_TOKEN }}"`
      : `token = "${input.token}"`,
  );
  lines.push("");
  if (input.sessionToken !== undefined) {
    lines.push("[metadatas]");
    lines.push(
      input.useEnvSessionToken
        ? `sessionToken = "{{ .Envs.VIBE_FRPC_SESSION_TOKEN }}"`
        : `sessionToken = "${input.sessionToken}"`,
    );
    lines.push("");
  }
  // Explicit heartbeats: frp turns them off by default when TCP multiplexing
  // is on, and the server's session hook checks revocation, expiry and plan
  // limits on each one (BOFF-26435).
  lines.push("[transport]");
  lines.push(`heartbeatInterval = ${heartbeat}`);
  lines.push(`heartbeatTimeout = ${heartbeat * 3}`);
  lines.push("");
  if (input.tlsEnable) {
    lines.push("[transport.tls]");
    lines.push("enable = true");
    // Verify the server certificate and its name (BOFF-26435).
    lines.push(`serverName = "${input.tlsServerName ?? input.serverAddr}"`);
    if (input.trustedCaFile !== undefined) {
      lines.push(`trustedCaFile = '${input.trustedCaFile}'`);
    }
    lines.push("");
  }
  // frpc (>= 0.64) rejects the inline `log.to` / `log.level` syntax with
  // `json: unknown field "log"`; the correct TOML is a [log] table.
  lines.push("[log]");
  lines.push('to = "console"');
  lines.push('level = "info"');
  lines.push("");

  lines.push("[[proxies]]");
  lines.push(`name = "${input.proxyName}"`);

  // Raw TCP over the ACA topology rides frp's tcpmux/httpconnect mux
  // instead of `type = "tcp"` — see the FrpcConfigInput.tcpmuxRoutingKey
  // jsdoc for why.
  const useTcpmux = input.protocol === "tcp" && input.tcpmuxRoutingKey;
  if (useTcpmux) {
    assertHostnameSafe("tcpmuxRoutingKey", input.tcpmuxRoutingKey as string);
    lines.push(`type = "tcpmux"`);
    lines.push(`multiplexer = "httpconnect"`);
    lines.push(`customDomains = ["${input.tcpmuxRoutingKey as string}"]`);
  } else {
    // Public HTTPS ends at the load balancer in front of frps, which serves
    // tunnels as virtual hosts over plain HTTP behind it; the server accepts
    // only `http` and `tcpmux` proxies (BOFF-26435).
    lines.push(
      `type = "${input.protocol === "https" ? "http" : input.protocol}"`,
    );
  }
  lines.push(`localIP = "${input.localHost}"`);
  lines.push(`localPort = ${input.localPort}`);
  if (
    input.httpUser !== undefined &&
    (useTcpmux || input.protocol === "http" || input.protocol === "https")
  ) {
    lines.push(`httpUser = "${input.httpUser}"`);
    lines.push(`httpPassword = "{{ .Envs.VIBE_FRPC_HTTP_PASSWORD }}"`);
  }

  if (!useTcpmux && (input.protocol === "http" || input.protocol === "https")) {
    // When the backend pre-computed a `subdomain` prefix, emit it as the
    // frpc `subdomain` field — frps then resolves the public URL via its
    // own `subDomainHost` config (`<subdomain>.<subDomainHost>`). The
    // managedHostname must NOT also appear in customDomains in this case.
    if (input.subdomain) {
      assertTomlSafe("subdomain", input.subdomain);
      lines.push(`subdomain = "${input.subdomain}"`);
    }

    // customDomains is reserved for user-owned FQDNs that are NOT under
    // the shard's subDomainHost. The managedHostname is intentionally
    // skipped here when `subdomain` is set.
    const userDomains = (input.customDomains ?? []).filter(
      (d) => d !== input.managedHostname,
    );
    if (!input.subdomain && input.managedHostname) {
      userDomains.unshift(input.managedHostname);
    }
    if (userDomains.length > 0) {
      lines.push(
        `customDomains = [${userDomains.map((d) => `"${d}"`).join(", ")}]`,
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}

/**
 * Pull required frp control-plane fields out of a session payload. Throws
 * with a descriptive error when anything is missing.
 */
export function extractFrpsHint(req: IssueSessionRequest): {
  serverAddr: string;
  serverPort: number;
  token: string;
  sessionToken?: string;
  proxyName: string;
  tlsEnable?: boolean;
  tlsServerName?: string;
  tcpmuxRoutingKey?: string;
  managedHostname?: string;
  subdomain?: string;
  customDomains?: string[];
  shardId?: string;
  sessionId?: string;
  httpUser?: string;
  httpPassword?: string;
} {
  const payload = req.controlPlanePayload ?? {};
  const serverAddr = payload["serverAddr"] ?? payload["shardHost"];
  const serverPort =
    payload["serverPort"] ?? payload["shardPort"] ?? payload["port"];
  const token = payload["token"] ?? payload["authToken"];
  const rawSessionToken = payload["sessionToken"] ?? payload["session_token"];
  const proxyName =
    payload["proxyName"] ?? payload["name"] ?? payload["serviceName"];
  if (typeof serverAddr !== "string") {
    throw new Error("controlPlanePayload.serverAddr is required");
  }
  if (typeof serverPort !== "number") {
    throw new Error("controlPlanePayload.serverPort is required");
  }
  if (typeof token !== "string") {
    throw new Error("controlPlanePayload.token is required");
  }
  let sessionToken: string | undefined;
  if (rawSessionToken !== undefined && rawSessionToken !== null) {
    if (
      typeof rawSessionToken !== "string" ||
      rawSessionToken.trim().length === 0
    ) {
      throw new Error(
        "controlPlanePayload.sessionToken must be a non-empty string",
      );
    }
    sessionToken = rawSessionToken.trim();
  }
  if (typeof proxyName !== "string") {
    throw new Error("controlPlanePayload.proxyName is required");
  }
  return {
    serverAddr,
    serverPort,
    token,
    sessionToken,
    proxyName,
    tlsEnable:
      typeof payload["tlsEnable"] === "boolean"
        ? (payload["tlsEnable"] as boolean)
        : undefined,
    tlsServerName:
      typeof payload["tlsServerName"] === "string"
        ? (payload["tlsServerName"] as string)
        : undefined,
    httpUser:
      typeof payload["httpUser"] === "string" && payload["httpUser"]
        ? (payload["httpUser"] as string)
        : undefined,
    httpPassword:
      typeof payload["httpPassword"] === "string" && payload["httpPassword"]
        ? (payload["httpPassword"] as string)
        : undefined,
    tcpmuxRoutingKey:
      typeof payload["tcpmuxRoutingKey"] === "string"
        ? (payload["tcpmuxRoutingKey"] as string)
        : undefined,
    managedHostname:
      typeof payload["managedHostname"] === "string"
        ? (payload["managedHostname"] as string)
        : undefined,
    subdomain:
      typeof payload["subdomain"] === "string"
        ? (payload["subdomain"] as string)
        : undefined,
    customDomains: Array.isArray(payload["customDomains"])
      ? (payload["customDomains"] as string[]).filter(
          (d): d is string => typeof d === "string",
        )
      : undefined,
    shardId:
      typeof payload["shardId"] === "string"
        ? (payload["shardId"] as string)
        : undefined,
    sessionId:
      typeof payload["sessionId"] === "string"
        ? (payload["sessionId"] as string)
        : undefined,
  };
}
