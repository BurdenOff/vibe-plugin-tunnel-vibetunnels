/**
 * BOFF-26435: the plugin verifies the VibeTunnels server certificate, sends
 * explicit heartbeats, maps public HTTPS onto frps virtual hosts and passes
 * the visitor sign-in without writing the password to disk.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { HostServices } from "@vibecontrols/plugin-sdk/contract";

import {
  DEFAULT_HEARTBEAT_INTERVAL_SECONDS,
  buildFrpcConfig,
  extractFrpsHint,
} from "../src/frpc-config.js";
import { VibeTunnelsProvider, resolveTrustedCaFile } from "../src/provider.js";
import { VIBETUNNELS_TRUSTED_ROOTS_PEM } from "../src/trusted-roots.js";
import { STORAGE_NS } from "../src/types.js";

const wireToken = ["wire", "shared", "tok"].join("-");
const visitorPassword = ["visitor", "pass", "9"].join("-");

const baseInput = {
  serverAddr: "frp.vibetunnels.com",
  serverPort: 443,
  token: wireToken,
  useEnvToken: true,
  proxyName: "ws-slug-12345678",
  protocol: "http" as const,
  localHost: "127.0.0.1",
  localPort: 3000,
  tlsEnable: true,
  subdomain: "myapp",
  managedHostname: "myapp.vibetunnels.com",
};

describe("buildFrpcConfig: server certificate checks", () => {
  it("names the server and the CA file when TLS is on", () => {
    const toml = buildFrpcConfig({
      ...baseInput,
      tlsServerName: "frp.vibetunnels.com",
      trustedCaFile:
        "/home/dev/.boff/vibecontrols/plugins/tunnel-vibetunnels/trusted-roots.pem",
    });
    expect(toml).toContain(
      '[transport.tls]\nenable = true\nserverName = "frp.vibetunnels.com"',
    );
    expect(toml).toContain(
      "trustedCaFile = '/home/dev/.boff/vibecontrols/plugins/tunnel-vibetunnels/trusted-roots.pem'",
    );
  });

  it("defaults the server name to the server address", () => {
    const toml = buildFrpcConfig(baseInput);
    expect(toml).toContain('serverName = "frp.vibetunnels.com"');
  });

  it("accepts a Windows CA path in a literal string", () => {
    const toml = buildFrpcConfig({
      ...baseInput,
      trustedCaFile: "C:\\Users\\Dev Name\\.boff\\trusted-roots.pem",
    });
    expect(toml).toContain(
      "trustedCaFile = 'C:\\Users\\Dev Name\\.boff\\trusted-roots.pem'",
    );
  });

  it("refuses a CA path that could break out of the TOML string", () => {
    for (const bad of [
      "/tmp/a'b.pem",
      "/tmp/a\nserverAddr=evil",
      "/tmp/\u0000",
    ]) {
      expect(() =>
        buildFrpcConfig({ ...baseInput, trustedCaFile: bad }),
      ).toThrow(/invalid trustedCaFile path/);
    }
  });

  it("refuses an unsafe server name", () => {
    expect(() =>
      buildFrpcConfig({ ...baseInput, tlsServerName: 'evil"\n[auth]' }),
    ).toThrow(/invalid tlsServerName/);
  });
});

describe("buildFrpcConfig: heartbeats and proxy types", () => {
  it("always writes an explicit heartbeat so the server checks each session", () => {
    const toml = buildFrpcConfig({ ...baseInput, tlsEnable: false });
    expect(toml).toContain(
      `[transport]\nheartbeatInterval = ${DEFAULT_HEARTBEAT_INTERVAL_SECONDS}\nheartbeatTimeout = ${DEFAULT_HEARTBEAT_INTERVAL_SECONDS * 3}`,
    );
    expect(toml).not.toContain("[transport.tls]");
  });

  it("accepts a custom heartbeat and refuses one out of range", () => {
    expect(
      buildFrpcConfig({ ...baseInput, heartbeatIntervalSeconds: 10 }),
    ).toContain("heartbeatInterval = 10\nheartbeatTimeout = 30");
    for (const bad of [0, 4, 301, 2.5]) {
      expect(() =>
        buildFrpcConfig({ ...baseInput, heartbeatIntervalSeconds: bad }),
      ).toThrow(/heartbeat interval/);
    }
  });

  it("serves a public HTTPS tunnel as an frps virtual host over http", () => {
    const toml = buildFrpcConfig({ ...baseInput, protocol: "https" });
    expect(toml).toContain('type = "http"');
    expect(toml).not.toContain('type = "https"');
    expect(toml).toContain('subdomain = "myapp"');
  });
});

describe("buildFrpcConfig: visitor sign-in", () => {
  it("writes the user and an environment reference, never the password", () => {
    const toml = buildFrpcConfig({ ...baseInput, httpUser: "dba" });
    expect(toml).toContain('httpUser = "dba"');
    expect(toml).toContain(
      'httpPassword = "{{ .Envs.VIBE_FRPC_HTTP_PASSWORD }}"',
    );
  });

  it("adds the sign-in to a tcpmux proxy", () => {
    const toml = buildFrpcConfig({
      ...baseInput,
      protocol: "tcp",
      subdomain: undefined,
      managedHostname: undefined,
      tcpmuxRoutingKey: "tun-1.tcpmux.local",
      httpUser: "dba",
    });
    expect(toml).toContain('type = "tcpmux"');
    expect(toml).toContain('httpUser = "dba"');
  });

  it("leaves the sign-in out of a plain tcp proxy, which cannot use it", () => {
    const toml = buildFrpcConfig({
      ...baseInput,
      protocol: "tcp",
      subdomain: undefined,
      managedHostname: undefined,
      httpUser: "dba",
    });
    expect(toml).not.toContain("httpUser");
  });

  it("refuses a user name that could inject TOML", () => {
    expect(() => buildFrpcConfig({ ...baseInput, httpUser: 'a"\nb' })).toThrow(
      /invalid httpUser/,
    );
  });
});

describe("extractFrpsHint: new fields", () => {
  it("reads the server name and sign-in from the payload", () => {
    const hint = extractFrpsHint({
      protocol: "http",
      localPort: 3000,
      controlPlanePayload: {
        serverAddr: "frp.vibetunnels.com",
        serverPort: 443,
        token: wireToken,
        proxyName: "p",
        tlsServerName: "frp.vibetunnels.com",
        httpUser: "dba",
        httpPassword: visitorPassword,
      },
    });
    expect(hint.tlsServerName).toBe("frp.vibetunnels.com");
    expect(hint.httpUser).toBe("dba");
    expect(hint.httpPassword).toBe(visitorPassword);
  });

  it("ignores empty sign-in values", () => {
    const hint = extractFrpsHint({
      protocol: "http",
      localPort: 3000,
      controlPlanePayload: {
        serverAddr: "frp.vibetunnels.com",
        serverPort: 443,
        token: wireToken,
        proxyName: "p",
        httpUser: "",
        httpPassword: "",
      },
    });
    expect(hint.httpUser).toBeUndefined();
    expect(hint.httpPassword).toBeUndefined();
  });
});

describe("provider: CA file and stored sign-in", () => {
  const origDir = process.env["VIBECONTROLS_DIR"];
  const origCa = process.env["VIBETUNNELS_TRUSTED_CA_FILE"];
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), "vibe-vt-tls-"));
    process.env["VIBECONTROLS_DIR"] = tempRoot;
    delete process.env["VIBETUNNELS_TRUSTED_CA_FILE"];
  });

  afterEach(() => {
    if (origDir === undefined) delete process.env["VIBECONTROLS_DIR"];
    else process.env["VIBECONTROLS_DIR"] = origDir;
    if (origCa === undefined) delete process.env["VIBETUNNELS_TRUSTED_CA_FILE"];
    else process.env["VIBETUNNELS_TRUSTED_CA_FILE"] = origCa;
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it("writes the bundled public roots to the plugin directory", () => {
    const path = resolveTrustedCaFile();
    expect(path.startsWith(tempRoot)).toBe(true);
    const pem = readFileSync(path, "utf-8");
    expect(pem).toBe(VIBETUNNELS_TRUSTED_ROOTS_PEM + "\n");
    expect(pem.match(/BEGIN CERTIFICATE/g)?.length).toBe(3);
  });

  it("uses VIBETUNNELS_TRUSTED_CA_FILE when it exists and explains a wrong path", () => {
    const custom = resolveTrustedCaFile();
    process.env["VIBETUNNELS_TRUSTED_CA_FILE"] = custom;
    expect(resolveTrustedCaFile()).toBe(custom);
    process.env["VIBETUNNELS_TRUSTED_CA_FILE"] = join(tempRoot, "missing.pem");
    expect(() => resolveTrustedCaFile()).toThrow(/does not exist/);
  });

  it("issues a session with certificate checks and keeps the password off disk", async () => {
    const store = new Map<string, string>();
    const storage = {
      get: async (ns: string, key: string) => store.get(`${ns}:${key}`) ?? null,
      set: async (ns: string, key: string, value: string) => {
        store.set(`${ns}:${key}`, value);
      },
      delete: async (ns: string, key: string) => store.delete(`${ns}:${key}`),
      list: async () => [] as string[],
    };
    const provider = new VibeTunnelsProvider({
      storage,
      logger: undefined,
    } as unknown as HostServices);
    const tunnelId = "11111111-2222-3333-4444-555555555555";
    await provider.issueSession({
      protocol: "https",
      localPort: 3000,
      metadata: { backendTunnelId: tunnelId },
      controlPlanePayload: {
        serverAddr: "frp.vibetunnels.com",
        serverPort: 443,
        token: wireToken,
        sessionToken: "a".repeat(64),
        proxyName: "ws-demo-1234",
        tlsEnable: true,
        tlsServerName: "frp.vibetunnels.com",
        subdomain: "demo",
        managedHostname: "demo.vibetunnels.com",
        httpUser: "guest",
        httpPassword: visitorPassword,
      },
    });
    const configPath = join(
      tempRoot,
      "plugins",
      "tunnel-vibetunnels",
      `${tunnelId}.toml`,
    );
    const toml = readFileSync(configPath, "utf-8");
    expect(toml).toContain('serverName = "frp.vibetunnels.com"');
    expect(toml).toContain("trustedCaFile = '");
    expect(toml).toContain('type = "http"');
    expect(toml).toContain('httpUser = "guest"');
    expect(toml).not.toContain(visitorPassword);
    expect(
      existsSync(
        join(tempRoot, "plugins", "tunnel-vibetunnels", "trusted-roots.pem"),
      ),
    ).toBe(true);
    // The visitor password is never stored by the plugin (BOFF-26436).
    expect(store.has(`${STORAGE_NS}:http-password:${tunnelId}`)).toBe(false);
    expect(JSON.stringify([...store.values()])).not.toContain(visitorPassword);

    await provider.delete(tunnelId);
    expect(store.has(`${STORAGE_NS}:http-password:${tunnelId}`)).toBe(false);
  });
});
