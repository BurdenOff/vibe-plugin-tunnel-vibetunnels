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
