/**
 * BOFF-26436: what the plugin does across an agent restart, an agent crash, an frpc crash and a
 * stop by a person. The service brings a running tunnel back by issuing a NEW session and
 * starting it again; the plugin must therefore keep no session secret for reuse, must really
 * restart frpc on the new session, and must keep the tunnel's address and visitor sign-in.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { HostServices } from "@vibecontrols/plugin-sdk/contract";

import { VibeTunnelsProvider } from "../src/provider.js";
import { STORAGE_NS } from "../src/types.js";

const WIRE_TOKEN = ["wire", "shared", "frps", "restart"].join("-");
const FIRST_SESSION = "1".repeat(64);
const SECOND_SESSION = "2".repeat(64);
const VISITOR_PASSWORD = ["visitor", "pw", "9183"].join("-");

function makeStore(): Map<string, string> {
  return new Map<string, string>();
}

/** A provider on the given storage, the way the agent builds one at every start. */
function makeProvider(
  store: Map<string, string>,
  ensureFrpc?: () => Promise<string>,
  now?: () => number,
): VibeTunnelsProvider {
  const storage = {
    get: async (ns: string, key: string) => store.get(`${ns}:${key}`) ?? null,
    set: async (ns: string, key: string, value: string) => {
      store.set(`${ns}:${key}`, value);
    },
    delete: async (ns: string, key: string) => store.delete(`${ns}:${key}`),
    list: async (ns: string) =>
      [...store.keys()]
        .filter((k) => k.startsWith(`${ns}:`))
        .map((k) => k.slice(ns.length + 1)),
  };
  return new VibeTunnelsProvider(
    { storage, logger: undefined } as unknown as HostServices,
    {
      killGraceMs: 200,
      expirySweepIntervalMs: 60_000,
      ...(ensureFrpc ? { ensureFrpc } : {}),
      ...(now ? { now } : {}),
    },
  );
}

function payload(tunnelId: string, sessionToken: string) {
  return {
    protocol: "https" as const,
    localPort: 3005,
    metadata: { backendTunnelId: tunnelId },
    controlPlanePayload: {
      serverAddr: "frp.vibetunnels.com",
      serverPort: 443,
      token: WIRE_TOKEN,
      sessionToken,
      sessionId: `session-${sessionToken.slice(0, 4)}`,
      proxyName: `proxy-${tunnelId}`,
      managedHostname: `${tunnelId}.vibetunnels.com`,
      subdomain: tunnelId,
      tlsEnable: true,
      httpUser: "guest",
      httpPassword: VISITOR_PASSWORD,
    },
  };
}

function isAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => Promise<boolean> | boolean, ms = 3000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("condition not met in time");
}

describe("BOFF-26436: restart, crash and stop by a person", () => {
  const saved = {
    dir: process.env["VIBECONTROLS_DIR"],
    frpc: process.env["VIBETUNNELS_FRPC_PATH"],
  };
  let root: string;
  let envOut: string;
  const providers: VibeTunnelsProvider[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "vibe-vt-restart-"));
    process.env["VIBECONTROLS_DIR"] = root;
    envOut = join(root, "env.txt");
    const fakeFrpc = join(root, "fake-frpc.sh");
    writeFileSync(
      fakeFrpc,
      `#!/bin/sh
printf "SESSION=%s\\nPASSWORD=%s\\n" "\${VIBE_FRPC_SESSION_TOKEN:-<unset>}" "\${VIBE_FRPC_HTTP_PASSWORD:-<unset>}" > "${envOut}"
echo "start proxy success"
exec sleep 30
`,
      "utf-8",
    );
    chmodSync(fakeFrpc, 0o700);
    process.env["VIBETUNNELS_FRPC_PATH"] = fakeFrpc;
  });

  afterEach(async () => {
    for (const p of providers.splice(0)) {
      await p.stopAll().catch(() => undefined);
    }
    if (saved.dir === undefined) delete process.env["VIBECONTROLS_DIR"];
    else process.env["VIBECONTROLS_DIR"] = saved.dir;
    if (saved.frpc === undefined) delete process.env["VIBETUNNELS_FRPC_PATH"];
    else process.env["VIBETUNNELS_FRPC_PATH"] = saved.frpc;
    rmSync(root, { recursive: true, force: true });
  });

  function track(p: VibeTunnelsProvider): VibeTunnelsProvider {
    providers.push(p);
    return p;
  }

  it("after an agent restart the tunnel starts again only on a new session, with the same address and sign-in", async () => {
    const store = makeStore();
    const before = track(makeProvider(store));
    await before.issueSession(payload("tun-restart", FIRST_SESSION));
    const running = await before.start("tun-restart");
    expect(running.status).toBe("active");
    expect(readFileSync(envOut, "utf-8")).toContain(`SESSION=${FIRST_SESSION}`);

    // `vibe restart`: the agent's shutdown hook stops every tunnel.
    await before.stopAll();
    expect(isAlive(running.pid)).toBe(false);
    const afterShutdown = await before.getStatus("tun-restart");
    expect(afterShutdown?.status).toBe("stopped");
    expect(afterShutdown?.metadata?.["stopReason"]).toBe("agent-shutdown");

    // Nothing in storage can start it again: no token, no session token, no password.
    const stored = JSON.stringify([...store.entries()]);
    expect(stored).not.toContain(FIRST_SESSION);
    expect(stored).not.toContain(WIRE_TOKEN);
    expect(stored).not.toContain(VISITOR_PASSWORD);

    const after = track(makeProvider(store));
    await after.resumeOrphanedTunnels();
    await expect(after.start("tun-restart")).rejects.toThrow(
      /no session from the service/,
    );

    // The service issues a new session and starts it again.
    const session = await after.issueSession(
      payload("tun-restart", SECOND_SESSION),
    );
    expect(session.managedHostname).toBe("tun-restart.vibetunnels.com");
    const restarted = await after.start("tun-restart");
    expect(restarted.status).toBe("active");
    expect(restarted.url).toBe("https://tun-restart.vibetunnels.com");
    const env = readFileSync(envOut, "utf-8");
    expect(env).toContain(`SESSION=${SECOND_SESSION}`);
    expect(env).toContain(`PASSWORD=${VISITOR_PASSWORD}`);
    const toml = readFileSync(
      session.credentials?.["configPath"] as string,
      "utf-8",
    );
    expect(toml).toContain('subdomain = "tun-restart"');
    expect(toml).toContain('httpUser = "guest"');
    expect(toml).not.toContain(SECOND_SESSION);
    expect(toml).not.toContain(VISITOR_PASSWORD);
  });

  it("a session token is used for one start only", async () => {
    const store = makeStore();
    const provider = track(makeProvider(store));
    await provider.issueSession(payload("tun-once", FIRST_SESSION));
    await provider.start("tun-once");
    await provider.stop("tun-once");
    await expect(provider.start("tun-once")).rejects.toThrow(
      /no session from the service/,
    );
  });

  it("a new session on a running tunnel ends its frpc and the next start really starts it", async () => {
    const provider = track(makeProvider(makeStore()));
    await provider.issueSession(payload("tun-replace", FIRST_SESSION));
    const first = await provider.start("tun-replace");
    expect(isAlive(first.pid)).toBe(true);

    await provider.issueSession(payload("tun-replace", SECOND_SESSION));
    expect(isAlive(first.pid)).toBe(false);
    const second = await provider.start("tun-replace");
    expect(second.pid).not.toBe(first.pid);
    expect(isAlive(second.pid)).toBe(true);
    expect(readFileSync(envOut, "utf-8")).toContain(
      `SESSION=${SECOND_SESSION}`,
    );
  });

  it("a stop while frpc is still downloading keeps the tunnel stopped (BOFF-25835)", async () => {
    let finishDownload: () => void = () => undefined;
    const downloaded = new Promise<void>((resolve) => {
      finishDownload = resolve;
    });
    let downloadStarted: () => void = () => undefined;
    const downloading = new Promise<void>((resolve) => {
      downloadStarted = resolve;
    });
    const provider = track(
      makeProvider(makeStore(), async () => {
        downloadStarted();
        await downloaded;
        return process.env["VIBETUNNELS_FRPC_PATH"] as string;
      }),
    );
    await provider.issueSession(payload("tun-download", FIRST_SESSION));
    const starting = provider.start("tun-download");
    await downloading;
    await provider.stop("tun-download");
    finishDownload();
    await expect(starting).rejects.toThrow(/while frpc was being prepared/);
    expect((await provider.getStatus("tun-download"))?.status).toBe("stopped");
    expect(() => readFileSync(envOut, "utf-8")).toThrow();
  });

  it("a tunnel whose time runs out during the download is stopped, not started (BOFF-25835)", async () => {
    let clock = Date.parse("2026-12-30T06:00:00Z");
    let finishDownload: () => void = () => undefined;
    const downloaded = new Promise<void>((resolve) => {
      finishDownload = resolve;
    });
    let downloadStarted: () => void = () => undefined;
    const downloading = new Promise<void>((resolve) => {
      downloadStarted = resolve;
    });
    const provider = track(
      makeProvider(
        makeStore(),
        async () => {
          downloadStarted();
          await downloaded;
          return process.env["VIBETUNNELS_FRPC_PATH"] as string;
        },
        () => clock,
      ),
    );
    await provider.issueSession({
      ...payload("tun-expire", FIRST_SESSION),
      expiresAt: "2026-12-30T06:01:00Z",
    });
    const starting = provider.start("tun-expire");
    await downloading;
    clock = Date.parse("2026-12-30T06:02:00Z");
    finishDownload();
    await expect(starting).rejects.toThrow(/expired at/);
    expect((await provider.getStatus("tun-expire"))?.status).toBe("stopped");
    expect(() => readFileSync(envOut, "utf-8")).toThrow();
  });

  it("a new session during the download starts only on that new session (BOFF-25835)", async () => {
    let finishDownload: () => void = () => undefined;
    const downloaded = new Promise<void>((resolve) => {
      finishDownload = resolve;
    });
    let downloadStarted: () => void = () => undefined;
    const downloading = new Promise<void>((resolve) => {
      downloadStarted = resolve;
    });
    let slow = true;
    const provider = track(
      makeProvider(makeStore(), async () => {
        if (slow) {
          downloadStarted();
          await downloaded;
        }
        return process.env["VIBETUNNELS_FRPC_PATH"] as string;
      }),
    );
    await provider.issueSession(payload("tun-swap", FIRST_SESSION));
    const stale = provider.start("tun-swap");
    await downloading;
    await provider.issueSession(payload("tun-swap", SECOND_SESSION));
    finishDownload();
    await expect(stale).rejects.toThrow(/while frpc was being prepared/);
    slow = false;
    const started = await provider.start("tun-swap");
    expect(started.status).toBe("active");
    expect(readFileSync(envOut, "utf-8")).toContain(
      `SESSION=${SECOND_SESSION}`,
    );
  });

  it("after an agent crash a surviving frpc is kept and can still be stopped", async () => {
    const store = makeStore();
    const crashed = makeProvider(store);
    await crashed.issueSession(payload("tun-crash", FIRST_SESSION));
    const running = await crashed.start("tun-crash");
    // A crash runs no shutdown hook: the in-memory state is gone, frpc lives on.
    crashed.detachAll();
    expect(isAlive(running.pid)).toBe(true);

    const after = track(makeProvider(store));
    await after.resumeOrphanedTunnels();
    const adopted = await after.getStatus("tun-crash");
    expect(adopted?.status).toBe("active");
    expect(adopted?.pid).toBe(running.pid);

    await after.stop("tun-crash");
    await waitFor(() => !isAlive(running.pid));
    expect((await after.getStatus("tun-crash"))?.status).toBe("stopped");
  });

  it("after an agent crash whose frpc died too, the tunnel is reported stopped", async () => {
    const store = makeStore();
    const crashed = makeProvider(store);
    await crashed.issueSession(payload("tun-gone", FIRST_SESSION));
    const running = await crashed.start("tun-gone");
    crashed.detachAll();
    process.kill(running.pid as number, "SIGKILL");
    await waitFor(() => !isAlive(running.pid));

    const after = track(makeProvider(store));
    await after.resumeOrphanedTunnels();
    const status = await after.getStatus("tun-gone");
    expect(status?.status).toBe("stopped");
    expect(status?.pid).toBeUndefined();
  });

  it("an frpc that exits on its own is reported as an error, not as running", async () => {
    const provider = track(makeProvider(makeStore()));
    await provider.issueSession(payload("tun-frpc-crash", FIRST_SESSION));
    const running = await provider.start("tun-frpc-crash");
    process.kill(running.pid as number, "SIGKILL");
    await waitFor(
      async () =>
        (await provider.getStatus("tun-frpc-crash"))?.status === "error",
    );
    await expect(provider.start("tun-frpc-crash")).rejects.toThrow(
      /no session from the service/,
    );
  });

  it("a tunnel a person stopped stays stopped across a restart", async () => {
    const store = makeStore();
    const before = track(makeProvider(store));
    await before.issueSession(payload("tun-stopped", FIRST_SESSION));
    const running = await before.start("tun-stopped");
    await before.stop("tun-stopped");
    expect(isAlive(running.pid)).toBe(false);
    await before.stopAll();

    const after = track(makeProvider(store));
    await after.resumeOrphanedTunnels();
    const status = await after.getStatus("tun-stopped");
    expect(status?.status).toBe("stopped");
    expect(status?.metadata?.["stopReason"]).toBe("requested");
    await expect(after.start("tun-stopped")).rejects.toThrow(
      /no session from the service/,
    );
  });

  it("stores no session secret under the plugin namespace at any point", async () => {
    const store = makeStore();
    const provider = track(makeProvider(store));
    await provider.issueSession(payload("tun-none", FIRST_SESSION));
    for (const key of store.keys()) {
      expect(key.startsWith(`${STORAGE_NS}:token:`)).toBe(false);
      expect(key.startsWith(`${STORAGE_NS}:session-token:`)).toBe(false);
      expect(key.startsWith(`${STORAGE_NS}:http-password:`)).toBe(false);
    }
  });
});
