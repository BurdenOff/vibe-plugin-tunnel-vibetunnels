import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import {
  createPlugin,
  createPrereqsRoutes,
  FRPC_PREREQ,
  resolveFrpcBinarySync,
} from "../index.js";

const tempDirs: string[] = [];
const originalEnvPath = process.env["VIBETUNNELS_FRPC_PATH"];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  if (originalEnvPath === undefined)
    delete process.env["VIBETUNNELS_FRPC_PATH"];
  else process.env["VIBETUNNELS_FRPC_PATH"] = originalEnvPath;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * The agent calls `<apiPrefix>/prereqs/status` in process and treats a missing
 * prefix or a 404 as "this plugin needs nothing", which left frpc
 * uninstalled on clean machines (BOFF-33917).
 */
describe("prerequisite routes", () => {
  it("declares an API prefix and serves /prereqs/status under it", async () => {
    const dataDir = makeTempDir("vibe-plugin-prereqs-");
    const plugin = createPlugin({ name: "default", dataDir }) as ReturnType<
      typeof createPlugin
    > & { prerequisites?: unknown[] };
    expect(plugin.apiPrefix).toBe("/api/tunnel-vibetunnels");
    expect(plugin.prerequisites).toEqual([FRPC_PREREQ]);
    const routes = plugin.createRoutes?.();
    if (!(routes instanceof Elysia)) {
      throw new Error("createRoutes must return an Elysia app");
    }
    const app = new Elysia({ prefix: plugin.apiPrefix }).use(routes);
    const res = await app.handle(
      new Request("http://agent.local/api/tunnel-vibetunnels/prereqs/status"),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      satisfied: boolean;
      missing: Array<{ name: string; description?: string; detected?: string }>;
    };
    expect(typeof body.satisfied).toBe("boolean");
    if (!body.satisfied) {
      expect(body.missing[0]?.name).toBe("frpc");
      expect(body.missing[0]?.description).toContain("prereqs/install");
      expect(body.missing[0]?.detected).toContain("frpc");
    }
  });

  it("reports satisfied when VIBETUNNELS_FRPC_PATH points to an existing binary", async () => {
    const dir = makeTempDir("vibe-plugin-frpc-env-");
    const fakeFrpc = join(dir, "frpc");
    writeFileSync(fakeFrpc, "#!/bin/sh\necho 0.72.1\n");
    process.env["VIBETUNNELS_FRPC_PATH"] = fakeFrpc;

    expect(resolveFrpcBinarySync()).toBe(fakeFrpc);
    const app = new Elysia({ prefix: "/api/tunnel-vibetunnels" }).use(
      createPrereqsRoutes(),
    );
    const statusRes = await app.handle(
      new Request("http://agent.local/api/tunnel-vibetunnels/prereqs/status"),
    );
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toEqual({ satisfied: true, missing: [] });

    const installRes = await app.handle(
      new Request("http://agent.local/api/tunnel-vibetunnels/prereqs/install", {
        method: "POST",
      }),
    );
    expect(installRes.status).toBe(200);
    expect(await installRes.json()).toEqual({
      ok: true,
      installed: [],
      pendingSudo: [],
      errors: [],
    });
  });

  it("auto-downloads frpc via /prereqs/install when missing", async () => {
    let installedSpec: unknown;
    const app = new Elysia({ prefix: "/api/tunnel-vibetunnels" }).use(
      createPrereqsRoutes({
        resolveFrpc: () => null,
        installFrpc: async (spec) => {
          installedSpec = spec;
          return "/cache/frpc";
        },
        platform: "linux",
      }),
    );

    const statusRes = await app.handle(
      new Request("http://agent.local/api/tunnel-vibetunnels/prereqs/status"),
    );
    const statusBody = (await statusRes.json()) as {
      satisfied: boolean;
      missing: Array<{ name: string; description?: string; detected?: string }>;
    };
    expect(statusBody.satisfied).toBe(false);
    expect(statusBody.missing[0]?.name).toBe("frpc");
    expect(statusBody.missing[0]?.description).toContain(
      "VIBETUNNELS_FRPC_PATH",
    );

    const installRes = await app.handle(
      new Request("http://agent.local/api/tunnel-vibetunnels/prereqs/install", {
        method: "POST",
      }),
    );
    expect(installRes.status).toBe(200);
    expect(await installRes.json()).toEqual({
      ok: true,
      installed: ["frpc"],
      pendingSudo: [],
      errors: [],
    });
    expect(installedSpec).toMatchObject({
      name: "frpc",
      versionArgs: ["-v"],
      versionMatcher: "\\d+\\.\\d+",
    });
  });

  it("returns structured errors and actionable manual command when auto-download fails", async () => {
    const app = new Elysia({ prefix: "/api/tunnel-vibetunnels" }).use(
      createPrereqsRoutes({
        resolveFrpc: () => null,
        installFrpc: async () => {
          throw new Error("network offline");
        },
        platform: "darwin",
      }),
    );

    const installRes = await app.handle(
      new Request("http://agent.local/api/tunnel-vibetunnels/prereqs/install", {
        method: "POST",
      }),
    );
    expect(installRes.status).toBe(200);
    const body = (await installRes.json()) as {
      ok: boolean;
      installed: string[];
      pendingSudo: Array<{ name: string; command: string; reason: string }>;
      errors: Array<{ name: string; message: string }>;
    };
    expect(body.ok).toBe(false);
    expect(body.installed).toEqual([]);
    expect(body.pendingSudo).toHaveLength(1);
    expect(body.pendingSudo[0]?.name).toBe("frpc");
    expect(body.pendingSudo[0]?.command).toBe("brew install frp");
    expect(body.pendingSudo[0]?.reason).toContain("network offline");
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0]?.name).toBe("frpc");
    expect(body.errors[0]?.message).toContain("network offline");
    expect(body.errors[0]?.message).toContain("brew install frp");

    const uninstallRes = await app.handle(
      new Request(
        "http://agent.local/api/tunnel-vibetunnels/prereqs/uninstall",
        { method: "POST" },
      ),
    );
    expect(uninstallRes.status).toBe(200);
    expect(await uninstallRes.json()).toEqual({ ok: true });
  });
});
