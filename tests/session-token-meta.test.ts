import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { HostServices } from "@vibecontrols/plugin-sdk/contract";

import { buildFrpcConfig, extractFrpsHint } from "../src/frpc-config.js";
import { VibeTunnelsProvider } from "../src/provider.js";
import { STORAGE_NS } from "../src/types.js";

function makeProvider(opts?: { failOnSetKey?: string }) {
  const store = new Map<string, string>();
  const storage = {
    get: async (ns: string, key: string) => store.get(`${ns}:${key}`) ?? null,
    set: async (ns: string, key: string, value: string) => {
      if (opts?.failOnSetKey && key === opts.failOnSetKey) {
        throw new Error("Simulated storage write failure");
      }
      store.set(`${ns}:${key}`, value);
    },
    delete: async (ns: string, key: string) => store.delete(`${ns}:${key}`),
    list: async (ns: string) => {
      const prefix = `${ns}:`;
      return [...store.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((k) => k.slice(prefix.length));
    },
  };
  const hostServices = {
    storage,
    logger: undefined,
  } as unknown as HostServices;
  return { provider: new VibeTunnelsProvider(hostServices), store };
}

describe("BOFF-26435: frp metadatas sessionToken contract", () => {
  const origDir = process.env["VIBECONTROLS_DIR"];
  const origFrpcPath = process.env["VIBETUNNELS_FRPC_PATH"];
  const origAuthEnv = process.env["VIBE_FRPC_AUTH_TOKEN"];
  const origSessionEnv = process.env["VIBE_FRPC_SESSION_TOKEN"];
  let tempRoot: string;

  const wireToken = ["wire", "shared", "frps", "tok", "001"].join("-");
  const sessionToken =
    "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), "vibe-vt-sess-"));
    process.env["VIBECONTROLS_DIR"] = tempRoot;
  });

  afterEach(() => {
    if (origDir === undefined) delete process.env["VIBECONTROLS_DIR"];
    else process.env["VIBECONTROLS_DIR"] = origDir;
    if (origFrpcPath === undefined) delete process.env["VIBETUNNELS_FRPC_PATH"];
    else process.env["VIBETUNNELS_FRPC_PATH"] = origFrpcPath;
    if (origAuthEnv === undefined) delete process.env["VIBE_FRPC_AUTH_TOKEN"];
    else process.env["VIBE_FRPC_AUTH_TOKEN"] = origAuthEnv;
    if (origSessionEnv === undefined)
      delete process.env["VIBE_FRPC_SESSION_TOKEN"];
    else process.env["VIBE_FRPC_SESSION_TOKEN"] = origSessionEnv;
    rmSync(tempRoot, { recursive: true, force: true });
  });

  describe("extractFrpsHint", () => {
    const basePayload = {
      serverAddr: "frp.vibetunnels.com",
      serverPort: 443,
      token: wireToken,
      proxyName: "ws-slug-12345678",
    };

    it("extracts camelCase sessionToken separately from wire token", () => {
      const hint = extractFrpsHint({
        protocol: "https",
        localPort: 3000,
        controlPlanePayload: {
          ...basePayload,
          sessionToken: `  ${sessionToken}  `,
        },
      });
      expect(hint.token).toBe(wireToken);
      expect(hint.sessionToken).toBe(sessionToken);
    });

    it("falls back to snake_case session_token matching frps-hook.rest.ts", () => {
      const hint = extractFrpsHint({
        protocol: "https",
        localPort: 3000,
        controlPlanePayload: {
          ...basePayload,
          session_token: sessionToken,
        },
      });
      expect(hint.sessionToken).toBe(sessionToken);
    });

    it("returns undefined sessionToken when omitted or null", () => {
      const omitted = extractFrpsHint({
        protocol: "http",
        localPort: 8080,
        controlPlanePayload: basePayload,
      });
      expect(omitted.sessionToken).toBeUndefined();

      const nulled = extractFrpsHint({
        protocol: "http",
        localPort: 8080,
        controlPlanePayload: { ...basePayload, sessionToken: null },
      });
      expect(nulled.sessionToken).toBeUndefined();
    });

    it("rejects empty, whitespace-only, or non-string sessionToken values", () => {
      for (const bad of ["", "   ", 42, {}, []]) {
        expect(() =>
          extractFrpsHint({
            protocol: "http",
            localPort: 8080,
            controlPlanePayload: { ...basePayload, sessionToken: bad },
          }),
        ).toThrow(/sessionToken must be a non-empty string/);
      }
      expect(() =>
        extractFrpsHint({
          protocol: "http",
          localPort: 8080,
          controlPlanePayload: { ...basePayload, session_token: "  " },
        }),
      ).toThrow(/sessionToken must be a non-empty string/);
    });
  });

  describe("buildFrpcConfig", () => {
    const baseInput = {
      serverAddr: "frp.vibetunnels.com",
      serverPort: 443,
      token: wireToken,
      useEnvToken: true,
      proxyName: "ws-slug-12345678",
      protocol: "https" as const,
      localHost: "127.0.0.1",
      localPort: 3000,
      tlsEnable: true,
      subdomain: "myapp",
      managedHostname: "myapp.vibetunnels.com",
    };

    it("emits top-level [metadatas] env template before [transport.tls] and [[proxies]]", () => {
      const toml = buildFrpcConfig({
        ...baseInput,
        sessionToken,
        useEnvSessionToken: true,
      });
      expect(toml).not.toContain(sessionToken);
      expect(toml).toContain(
        '[metadatas]\nsessionToken = "{{ .Envs.VIBE_FRPC_SESSION_TOKEN }}"',
      );
      expect(toml.indexOf("[metadatas]")).toBeGreaterThan(
        toml.indexOf("[auth]"),
      );
      expect(toml.indexOf("[metadatas]")).toBeLessThan(
        toml.indexOf("[transport.tls]"),
      );
      expect(toml.indexOf("[metadatas]")).toBeLessThan(
        toml.indexOf("[[proxies]]"),
      );
    });

    it("emits literal sessionToken when useEnvSessionToken is false", () => {
      const toml = buildFrpcConfig({
        ...baseInput,
        sessionToken,
        useEnvSessionToken: false,
      });
      expect(toml).toContain(`[metadatas]\nsessionToken = "${sessionToken}"`);
    });

    it("omits [metadatas] when sessionToken is undefined", () => {
      const toml = buildFrpcConfig(baseInput);
      expect(toml).not.toContain("[metadatas]");
      expect(toml).not.toContain("sessionToken");
    });

    it("works with tcpmux routing key keyed by tunnel.id", () => {
      const toml = buildFrpcConfig({
        ...baseInput,
        protocol: "tcp",
        subdomain: undefined,
        managedHostname: undefined,
        tcpmuxRoutingKey: "tun-uuid-1234.tcpmux.local",
        sessionToken,
        useEnvSessionToken: true,
      });
      expect(toml).toContain(
        '[metadatas]\nsessionToken = "{{ .Envs.VIBE_FRPC_SESSION_TOKEN }}"',
      );
      expect(toml).toContain('type = "tcpmux"');
      expect(toml).toContain('multiplexer = "httpconnect"');
      expect(toml).toContain('customDomains = ["tun-uuid-1234.tcpmux.local"]');
    });

    it("rejects unsafe or empty sessionToken to prevent TOML injection", () => {
      for (const bad of ["", 'abc"\nadmin = "true', "has space"]) {
        expect(() =>
          buildFrpcConfig({
            ...baseInput,
            sessionToken: bad,
            useEnvSessionToken: true,
          }),
        ).toThrow(/invalid sessionToken/);
      }
    });
  });

  describe("VibeTunnelsProvider lifecycle", () => {
    function samplePayload(tunnelId: string, includeSessionToken = true) {
      return {
        protocol: "http" as const,
        localPort: 3005,
        metadata: { backendTunnelId: tunnelId },
        controlPlanePayload: {
          serverAddr: "frp.vibetunnels.com",
          serverPort: 443,
          token: wireToken,
          ...(includeSessionToken ? { sessionToken } : {}),
          proxyName: `proxy-${tunnelId}`,
          managedHostname: `${tunnelId}.vibetunnels.com`,
          tlsEnable: true,
        },
      };
    }

    it("never stores the session secrets and keeps them out of TOML (BOFF-26436)", async () => {
      const { provider, store } = makeProvider();
      const session = await provider.issueSession(samplePayload("tun-meta-1"));
      const configPath = session.credentials?.["configPath"] as string;
      const toml = readFileSync(configPath, "utf-8");

      expect(toml).not.toContain(wireToken);
      expect(toml).not.toContain(sessionToken);
      expect(toml).toContain('token = "{{ .Envs.VIBE_FRPC_AUTH_TOKEN }}"');
      expect(toml).toContain(
        '[metadatas]\nsessionToken = "{{ .Envs.VIBE_FRPC_SESSION_TOKEN }}"',
      );
      expect(store.has(`${STORAGE_NS}:token:tun-meta-1`)).toBe(false);
      expect(store.has(`${STORAGE_NS}:session-token:tun-meta-1`)).toBe(false);
      expect(JSON.stringify([...store.values()])).not.toContain(sessionToken);
      expect(JSON.stringify([...store.values()])).not.toContain(wireToken);

      await provider.delete("tun-meta-1");
      expect(existsSync(configPath)).toBe(false);
      expect(store.has(`${STORAGE_NS}:token:tun-meta-1`)).toBe(false);
      expect(store.has(`${STORAGE_NS}:session-token:tun-meta-1`)).toBe(false);

      await provider.issueSession(samplePayload("tun-meta-rot"));
      expect(store.has(`${STORAGE_NS}:session-token:tun-meta-rot`)).toBe(false);
      await expect(provider.rotate("tun-meta-rot")).rejects.toThrow(
        /rotate requires/,
      );
      expect(store.has(`${STORAGE_NS}:token:tun-meta-rot`)).toBe(false);
      expect(store.has(`${STORAGE_NS}:session-token:tun-meta-rot`)).toBe(false);
    });

    it("removes a session token an older release stored, on re-issue and on failure", async () => {
      const { provider, store } = makeProvider();
      // What a release before BOFF-26436 left in storage.
      store.set(`${STORAGE_NS}:session-token:tun-reissue`, sessionToken);
      store.set(`${STORAGE_NS}:token:tun-reissue`, wireToken);
      await provider.issueSession(samplePayload("tun-reissue", true));
      expect(store.has(`${STORAGE_NS}:session-token:tun-reissue`)).toBe(false);
      expect(store.has(`${STORAGE_NS}:token:tun-reissue`)).toBe(false);

      const session2 = await provider.issueSession(
        samplePayload("tun-reissue", false),
      );
      const toml = readFileSync(
        session2.credentials?.["configPath"] as string,
        "utf-8",
      );
      expect(toml).not.toContain("[metadatas]");
      expect(store.has(`${STORAGE_NS}:session-token:tun-reissue`)).toBe(false);

      const failing = makeProvider({
        failOnSetKey: "sessions:tun-fail-meta",
      });
      await expect(
        failing.provider.issueSession(samplePayload("tun-fail-meta", true)),
      ).rejects.toThrow(/Simulated storage write failure/);
      expect(
        failing.store.has(`${STORAGE_NS}:session-token:tun-fail-meta`),
      ).toBe(false);
      expect(failing.store.has(`${STORAGE_NS}:token:tun-fail-meta`)).toBe(
        false,
      );
    });

    it("passes stored auth and session tokens via env on start and strips stale ambient env vars", async () => {
      const fakeFrpc = join(tempRoot, "fake-frpc.sh");
      const envOut = join(tempRoot, "captured-env.txt");
      writeFileSync(
        fakeFrpc,
        `#!/bin/sh
printf "AUTH=%s\\nSESSION=%s\\n" "\${VIBE_FRPC_AUTH_TOKEN:-<unset>}" "\${VIBE_FRPC_SESSION_TOKEN:-<unset>}" > "${envOut}"
echo "start proxy success"
sleep 10
`,
        "utf-8",
      );
      chmodSync(fakeFrpc, 0o700);
      process.env["VIBETUNNELS_FRPC_PATH"] = fakeFrpc;
      process.env["VIBE_FRPC_AUTH_TOKEN"] = "stale-ambient-auth";
      process.env["VIBE_FRPC_SESSION_TOKEN"] = "stale-ambient-session";

      const { provider } = makeProvider();
      try {
        await provider.issueSession(samplePayload("tun-start-with", true));
        await provider.start("tun-start-with");
        const capturedWith = readFileSync(envOut, "utf-8");
        expect(capturedWith).toContain(`AUTH=${wireToken}`);
        expect(capturedWith).toContain(`SESSION=${sessionToken}`);
        await provider.stop("tun-start-with");

        await provider.issueSession(samplePayload("tun-start-without", false));
        await provider.start("tun-start-without");
        const capturedWithout = readFileSync(envOut, "utf-8");
        expect(capturedWithout).toContain(`AUTH=${wireToken}`);
        expect(capturedWithout).toContain("SESSION=<unset>");
        expect(capturedWithout).not.toContain("stale-ambient-session");
        await provider.stop("tun-start-without");
      } finally {
        provider.detachAll();
      }
    });
  });
});
