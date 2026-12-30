import { describe, expect, it } from "bun:test";

import type { InstallBinarySpec } from "@vibecontrols/plugin-sdk/install";

import {
  ensureFrpcBinary,
  FRPC_INSTALL_SPEC,
  FrpcNotFoundError,
} from "../frpc-binary.js";

describe("ensureFrpcBinary (BOFF-25835)", () => {
  it("uses an frpc that is already there without downloading", async () => {
    let installs = 0;
    const path = await ensureFrpcBinary({
      resolve: () => "/usr/local/bin/frpc",
      install: async () => {
        installs += 1;
        return "/cache/frpc";
      },
    });
    expect(path).toBe("/usr/local/bin/frpc");
    expect(installs).toBe(0);
  });

  it("downloads the pinned frpc on the first start of a fresh agent", async () => {
    let installed: string | null = null;
    const specs: InstallBinarySpec[] = [];
    const path = await ensureFrpcBinary({
      resolve: () => installed,
      install: async (spec) => {
        specs.push(spec);
        installed = "/home/dev/.boff/vibecontrols/tools/frpc";
        return installed;
      },
    });
    expect(path).toBe("/home/dev/.boff/vibecontrols/tools/frpc");
    expect(specs).toEqual([FRPC_INSTALL_SPEC]);
  });

  it("shares one download between starts that run at the same time", async () => {
    let installs = 0;
    let finish: (path: string) => void = () => undefined;
    const download = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const deps = {
      resolve: () => null,
      install: () => {
        installs += 1;
        return download;
      },
    };
    const first = ensureFrpcBinary(deps);
    const second = ensureFrpcBinary(deps);
    finish("/cache/frpc");
    expect(await first).toBe("/cache/frpc");
    expect(await second).toBe("/cache/frpc");
    expect(installs).toBe(1);
  });

  it("says why the download failed and what to run instead", async () => {
    const attempt = ensureFrpcBinary({
      resolve: () => null,
      install: async () => {
        throw new Error("getaddrinfo ENOTFOUND github.com");
      },
      platform: "linux",
    });
    await expect(attempt).rejects.toBeInstanceOf(FrpcNotFoundError);
    await expect(attempt).rejects.toThrow(/could not be downloaded/);
    await expect(attempt).rejects.toThrow(/ENOTFOUND github\.com/);
    await expect(attempt).rejects.toThrow(/VIBETUNNELS_FRPC_PATH/);
  });

  it("tries the download again on the next start after a failure", async () => {
    let calls = 0;
    const deps = {
      resolve: () => null,
      install: async () => {
        calls += 1;
        if (calls === 1) throw new Error("connection reset");
        return "/cache/frpc";
      },
    };
    await expect(ensureFrpcBinary(deps)).rejects.toBeInstanceOf(
      FrpcNotFoundError,
    );
    expect(await ensureFrpcBinary(deps)).toBe("/cache/frpc");
    expect(calls).toBe(2);
  });
});
