import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import { createPlugin } from "../index.js";

/**
 * The agent calls `<apiPrefix>/prereqs/status` in process and treats a missing
 * prefix or a 404 as "this plugin needs nothing", which left frpc
 * uninstalled on clean machines.
 */
describe("prerequisite routes", () => {
  it("declares an API prefix and serves /prereqs/status under it", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "vibe-plugin-prereqs-"));
    try {
      const plugin = createPlugin({ name: "default", dataDir });
      expect(plugin.apiPrefix).toBe("/api/tunnel-vibetunnels");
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
        missing: { name: string }[];
      };
      expect(typeof body.satisfied).toBe("boolean");
      if (!body.satisfied) expect(body.missing[0]?.name).toBe("frpc");
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
