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

import { resolveBinary } from "@vibecontrols/plugin-sdk/install";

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
    return "scoop install frpc    # or download from https://github.com/fatedier/frp/releases";
  }
  return "download frp from https://github.com/fatedier/frp/releases and place frpc on your PATH (or set VIBETUNNELS_FRPC_PATH)";
}

/**
 * Build an actionable error / prerequisite description for a missing `frpc`
 * binary.
 */
export function formatFrpcInstallMessage(
  platform: NodeJS.Platform = process.platform,
  reason?: string,
): string {
  const prefix = reason ? `${reason}. ` : "";
  const manual = manualFrpcInstallCommand(platform);
  return (
    `${prefix}Run \`vibe plugin prereqs @vibecontrols/vibe-plugin-tunnel-vibetunnels\` ` +
    `(or POST /api/tunnel-vibetunnels/prereqs/install) to auto-download frpc, ` +
    `or install it manually (${manual}) and set VIBETUNNELS_FRPC_PATH if outside PATH.`
  );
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
    formatFrpcInstallMessage(process.platform, "frpc is not installed"),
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
