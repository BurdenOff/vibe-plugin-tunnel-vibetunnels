/**
 * Resolve the path to an frpc binary.
 *
 * Resolution order:
 *   1. VIBETUNNELS_FRPC_PATH env var (if the file exists)
 *   2. The provider-managed binary cache (absolute path, immune to the PATH
 *      snapshot `Bun.which` takes at process start — the reason a freshly
 *      installed frpc was invisible to the running daemon on Windows) then the
 *      current PATH, via the SDK `resolveBinary` helper.
 *
 * Auto-download is wired through the plugin's `/prereqs/install` route which
 * calls the SDK `installBinary` helper. This module never downloads — it only
 * resolves what is already on disk so it is safe to call on every spawn.
 */
import { existsSync } from "node:fs";

import {
  installBinary,
  resolveBinary,
  type BinaryDownload,
  type InstallBinarySpec,
  type ToolPlatform,
} from "@vibecontrols/plugin-sdk/install";

/**
 * frp (fatedier/frp) release assets per platform. The provider downloads the
 * correct archive to the agent's binary cache (~/.boff/vibecontrols/tools) via
 * the SDK installer and extracts `frpc` from the versioned subdir within — so
 * frpc is owned + installed by THIS plugin and the thin agent never installs
 * it. frp's release assets do NOT publish a "latest" alias, so the version is
 * pinned. Once cached the binary is reused.
 */
export const FRP_VER = "0.72.1";
export const FRPC_DOWNLOADS: Partial<Record<ToolPlatform, BinaryDownload>> = {
  "linux-x64": {
    url: `https://github.com/fatedier/frp/releases/download/v${FRP_VER}/frp_${FRP_VER}_linux_amd64.tar.gz`,
    sha256: "2cd1ea94ad059d457d52a74a5346fa7807ed196187405e834f5547df20ee4394",
    archive: "tar.gz",
    binaryWithinArchive: `frp_${FRP_VER}_linux_amd64/frpc`,
  },
  "linux-arm64": {
    url: `https://github.com/fatedier/frp/releases/download/v${FRP_VER}/frp_${FRP_VER}_linux_arm64.tar.gz`,
    sha256: "3e871c34999cc25a20078fe3ccd3e58c6bdd339abe7a07320c5431cb08f0ce2d",
    archive: "tar.gz",
    binaryWithinArchive: `frp_${FRP_VER}_linux_arm64/frpc`,
  },
  "darwin-x64": {
    url: `https://github.com/fatedier/frp/releases/download/v${FRP_VER}/frp_${FRP_VER}_darwin_amd64.tar.gz`,
    sha256: "01fd607f73775a79dc7dd4288413b5e0f8efcf790182f05b6ea979e7d88ae039",
    archive: "tar.gz",
    binaryWithinArchive: `frp_${FRP_VER}_darwin_amd64/frpc`,
  },
  "darwin-arm64": {
    url: `https://github.com/fatedier/frp/releases/download/v${FRP_VER}/frp_${FRP_VER}_darwin_arm64.tar.gz`,
    sha256: "05b04f1b23ada78c1bd683f510914e4631e8726a3c069a2ab0327600b0aea6cc",
    archive: "tar.gz",
    binaryWithinArchive: `frp_${FRP_VER}_darwin_arm64/frpc`,
  },
  "win32-x64": {
    url: `https://github.com/fatedier/frp/releases/download/v${FRP_VER}/frp_${FRP_VER}_windows_amd64.zip`,
    sha256: "a84999c49c57a6a984b294b569b4432529a526d3772e213da21eb8a2802f4e25",
    archive: "zip",
    binaryWithinArchive: `frp_${FRP_VER}_windows_amd64/frpc.exe`,
  },
};

/** What the SDK installer needs to download and check frpc. */
export const FRPC_INSTALL_SPEC: InstallBinarySpec = {
  name: "frpc",
  downloads: FRPC_DOWNLOADS,
  versionArgs: ["-v"],
  versionMatcher: "\\d+\\.\\d+",
};

export class FrpcNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FrpcNotFoundError";
  }
}

/**
 * Pick the OS-appropriate manual install command for `frpc` when automatic
 * download is unavailable (offline host, unsupported architecture, etc.).
 */
export function manualFrpcInstallCommand(
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "darwin") return "brew install frp";
  if (platform === "win32") {
    // Scoop's main bucket ships frp as `frp` (frpc.exe and frps.exe).
    return "scoop install frp    # or download frp_<version>_windows_amd64.zip from https://github.com/fatedier/frp/releases";
  }
  return "download frp from https://github.com/fatedier/frp/releases and place frpc on your PATH (or set VIBETUNNELS_FRPC_PATH)";
}

const PACKAGE_NAME = "@vibecontrols/vibe-plugin-tunnel-vibetunnels";

/**
 * Build an actionable error / prerequisite description for a missing `frpc`
 * binary. Without a `reason` it describes the missing binary and the
 * automatic download; with one (the automatic download already failed) it
 * gives the manual route only, since running the download again would fail
 * the same way.
 */
export function formatFrpcInstallMessage(
  platform: NodeJS.Platform = process.platform,
  reason?: string,
): string {
  const manual = manualFrpcInstallCommand(platform);
  if (reason) {
    return (
      `${reason}. Install frpc yourself (${manual}), set VIBETUNNELS_FRPC_PATH ` +
      `to its full path if it is not on PATH, then check again with ` +
      `\`vibe plugin prereqs ${PACKAGE_NAME} status\`.`
    );
  }
  return (
    `Run \`vibe plugin prereqs ${PACKAGE_NAME} install\` ` +
    `(or POST /api/tunnel-vibetunnels/prereqs/install) to auto-download frpc, ` +
    `or install it manually (${manual}) and set VIBETUNNELS_FRPC_PATH if outside PATH.`
  );
}

/**
 * Error codes Windows gives when a file the agent is writing is taken away
 * from it. Microsoft Defender classifies frp, the open-source tunnel client
 * VibeTunnels uses, as a threat (seen 26 Dec 2026 as
 * `Trojan:Win32/Kepavll!rfn` on the frp 0.72.1 Windows zip) and quarantines
 * the download while it is written; Bun reports that as `EUNKNOWN` on open.
 */
const WINDOWS_BLOCKED_WRITE_CODES = new Set([
  "EUNKNOWN",
  "EPERM",
  "EACCES",
  "EBUSY",
]);

function errorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Say why the automatic frpc download failed and what the person can do.
 * On Windows a write that is refused or vanishes almost always means an
 * antivirus quarantined frp; say so and point at Protection history, since
 * the raw `EUNKNOWN: unknown error, open '...artifact'` names neither the
 * cause nor the next step (BOFF-33917).
 */
export function describeFrpcDownloadFailure(
  err: unknown,
  platform: NodeJS.Platform = process.platform,
): string {
  const raw = err instanceof Error ? err.message : String(err);
  const code = errorCode(err) ?? raw.match(/\b(E[A-Z]+)\b/)?.[1];
  const virus = /virus|potentially unwanted|threat/i.test(raw);
  if (
    platform === "win32" &&
    (virus || (code !== undefined && WINDOWS_BLOCKED_WRITE_CODES.has(code)))
  ) {
    return (
      `frpc auto-download failed: Windows did not let the agent write the frp download (${code ?? raw}). ` +
      `Microsoft Defender or another antivirus most likely quarantined it: Defender reports frp, ` +
      `the open-source tunnel client VibeTunnels uses (https://github.com/fatedier/frp), as a threat. ` +
      `Check Windows Security > Virus & threat protection > Protection history; if you trust frp, ` +
      `allow it there and run \`vibe plugin prereqs ${PACKAGE_NAME} install\` again`
    );
  }
  return `frpc auto-download failed: ${raw}`;
}

/**
 * Synchronous binary resolution checking `VIBETUNNELS_FRPC_PATH` first, then
 * the VibeControls agent binary cache and `PATH` via the SDK helper.
 */
export function resolveFrpcBinarySync(
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (path: string) => boolean = existsSync,
  sdkResolve: (name: string) => string | null = (name) => resolveBinary(name),
): string | null {
  const envPath = env["VIBETUNNELS_FRPC_PATH"]?.trim();
  if (envPath && fileExists(envPath)) return envPath;

  return sdkResolve("frpc");
}

export async function resolveFrpcBinary(): Promise<string> {
  const resolved = resolveFrpcBinarySync();
  if (resolved) return resolved;

  throw new FrpcNotFoundError(
    `frpc is not installed. ${formatFrpcInstallMessage(process.platform)}`,
  );
}

/**
 * Verify the frpc binary is invocable. Returns version text on success.
 */
export async function verifyFrpc(
  frpcPath: string,
): Promise<{ ok: true; version: string } | { ok: false; message: string }> {
  try {
    const proc = Bun.spawn([frpcPath, "-v"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const text = await new Response(proc.stdout).text();
    const code = await proc.exited;
    if (code !== 0) {
      return { ok: false, message: `frpc exited with code ${code}` };
    }
    return { ok: true, version: text.trim() };
  } catch (err) {
    return { ok: false, message: String(err) };
  }
}

export interface EnsureFrpcDeps {
  resolve?: () => string | null;
  install?: (spec: InstallBinarySpec) => Promise<string>;
  platform?: NodeJS.Platform;
}

let frpcDownload: Promise<string> | null = null;

/**
 * The frpc to start a tunnel with, downloaded into the agent binary cache on
 * first use (BOFF-25835). Every agent installs this plugin by itself
 * (BOFF-25822), but the first-run prerequisite step does not always run for
 * it, so a fresh agent had the plugin without frpc and its first VibeTunnels
 * start failed with "frpc is not installed". The download is the same one
 * `/prereqs/install` does (pinned version, checked sha256); concurrent starts
 * share one download. When it fails, the error says why and what to run.
 */
export async function ensureFrpcBinary(
  deps: EnsureFrpcDeps = {},
): Promise<string> {
  const resolve = deps.resolve ?? (() => resolveFrpcBinarySync());
  const install = deps.install ?? installBinary;
  const platform = deps.platform ?? process.platform;

  const existing = resolve();
  if (existing) return existing;

  if (!frpcDownload) {
    frpcDownload = install(FRPC_INSTALL_SPEC).finally(() => {
      frpcDownload = null;
    });
  }
  try {
    const installed = await frpcDownload;
    return resolve() ?? installed;
  } catch (err) {
    throw new FrpcNotFoundError(
      `frpc is not installed and could not be downloaded. ${formatFrpcInstallMessage(
        platform,
        describeFrpcDownloadFailure(err, platform),
      )}`,
    );
  }
}
