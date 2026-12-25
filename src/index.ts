/**
 * @vibecontrols/vibe-plugin-tunnel-vibetunnels
 *
 * frp-based tunnel provider for the VibeControls Agent. Registers a
 * concrete TunnelProvider named "tunnel-vibetunnels" in the agent's
 * service registry, which the tunnel manager plugin dispatches to.
 *
 * Migrated to consume `@vibecontrols/plugin-sdk` for the contract,
 * lifecycle, telemetry, logger and provider-registry helpers.
 */
import { readFileSync } from "node:fs";
import { Elysia } from "elysia";

import {
  BoundLogger,
  createLifecycleHooks,
  ProviderRegistry,
  TelemetryEmitter,
} from "@vibecontrols/plugin-sdk";
import type {
  HostServices,
  ProfileContext,
  VibePlugin,
  VibePluginFactory,
} from "@vibecontrols/plugin-sdk/contract";
import {
  installBinary,
  type BinaryDownload,
  type InstallBinarySpec,
  type ToolPlatform,
} from "@vibecontrols/plugin-sdk/install";

import {
  formatFrpcInstallMessage,
  manualFrpcInstallCommand,
  resolveFrpcBinarySync,
} from "./frpc-binary.js";
import { VibeTunnelsProvider } from "./provider.js";
import { PROVIDER_NAME, type TunnelProvider } from "./types.js";

function readPackageVersion(): string {
  try {
    const pkgPath = new URL("../package.json", import.meta.url);
    const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
      version?: unknown;
    };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    /* fallback below if package.json is unavailable */
  }
  return "0.0.0";
}

const PLUGIN_VERSION = readPackageVersion();

/**
 * frp (fatedier/frp) release assets per platform. The provider downloads the
 * correct archive to the agent's binary cache (~/.boff/vibecontrols/tools) via
 * the SDK installer and extracts `frpc` from the versioned subdir within — so
 * frpc is owned + installed by THIS plugin and the thin agent never installs
 * it. frp's release assets do NOT publish a "latest" alias, so the version is
 * pinned. Once cached the binary is reused.
 */
const FRP_VER = "0.72.1";
const FRPC_DOWNLOADS: Partial<Record<ToolPlatform, BinaryDownload>> = {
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

export interface FrpcPrereqsDeps {
  resolveFrpc?: () => string | null;
  installFrpc?: (spec: InstallBinarySpec) => Promise<string>;
  platform?: NodeJS.Platform;
}

export const FRPC_PREREQ = {
  name: "frpc",
  kind: "binary" as const,
  requiresSudo: false,
  description:
    "frp client (auto-downloaded to the agent binary cache via /prereqs/install); spawned to open VibeTunnels",
};

/**
 * /prereqs routes — let the agent's first-run prerequisite flow report on and
 * auto-download frpc. `/status` reports presence via `VIBETUNNELS_FRPC_PATH`,
 * the agent binary cache, or PATH; `/install` downloads frpc into the agent
 * binary cache via `installBinary` when absent, with actionable manual fallback
 * instructions on failure.
 */
export function createPrereqsRoutes(deps: FrpcPrereqsDeps = {}) {
  const resolveFrpc = deps.resolveFrpc ?? (() => resolveFrpcBinarySync());
  const installFrpc = deps.installFrpc ?? installBinary;
  const platform = deps.platform ?? process.platform;

  return new Elysia({ prefix: "/prereqs" })
    .get("/status", () => {
      const frpc = resolveFrpc();
      return {
        satisfied: !!frpc,
        missing: frpc
          ? []
          : [
              {
                ...FRPC_PREREQ,
                description: formatFrpcInstallMessage(platform),
                detected:
                  "frpc binary not found in VIBETUNNELS_FRPC_PATH, agent binary cache, or PATH",
              },
            ],
      };
    })
    .post("/install", async () => {
      // Already resolvable (VIBETUNNELS_FRPC_PATH, cache, or PATH)? Nothing to do.
      if (resolveFrpc()) {
        return { ok: true, installed: [], pendingSudo: [], errors: [] };
      }
      // Auto-download frpc into the agent binary cache. No sudo: the cache
      // lives under the user's home dir.
      try {
        await installFrpc({
          name: "frpc",
          downloads: FRPC_DOWNLOADS,
          versionArgs: ["-v"],
          versionMatcher: "\\d+\\.\\d+",
        });
        return {
          ok: true,
          installed: ["frpc"],
          pendingSudo: [],
          errors: [],
        };
      } catch (err) {
        // Auto-download failed (offline, unsupported arch) — fall back to a
        // manual instruction so the operator can still recover.
        const rawMessage = err instanceof Error ? err.message : String(err);
        const manual = manualFrpcInstallCommand(platform);
        const guidance = formatFrpcInstallMessage(
          platform,
          `frpc auto-download failed: ${rawMessage}`,
        );
        return {
          ok: false,
          installed: [],
          pendingSudo: [
            {
              name: "frpc",
              command: manual,
              reason: guidance,
            },
          ],
          errors: [
            {
              name: "frpc",
              message: guidance,
            },
          ],
        };
      }
    })
    .post("/uninstall", () => ({ ok: true }));
}

/**
 * Local extension of the SDK contract — `providers` slot is an
 * agent-host extension surfaced to the runtime registry. The SDK
 * contract leaves it to the host implementation.
 */
type VibeTunnelsVibePlugin = VibePlugin & {
  prerequisites?: Array<{
    name: string;
    kind: "binary" | "npm" | "pip" | "cargo" | "manual";
    requiresSudo: boolean;
    description?: string;
  }>;
  providers?: { tunnel?: TunnelProvider };
};

/**
 * Module-level provider singleton — frpc subprocesses are global OS
 * resources and we must not spawn duplicate tunnels per profile. The
 * factory binds the provider once and reuses it across createPlugin
 * calls.
 */
let provider: VibeTunnelsProvider | null = null;

/**
 * Plugin contract V2 factory. Builds a fresh VibePlugin (with its own
 * lifecycle/telemetry instances and providers bag) per call. The
 * `provider` module-level binding is reused across calls because frpc
 * subprocesses are global OS resources — having two profile-instances
 * spawn duplicate tunnels would be unsafe.
 */
export const createPlugin: VibePluginFactory = (
  _ctx: ProfileContext,
): VibePlugin => {
  const telemetry = new TelemetryEmitter(PROVIDER_NAME, PLUGIN_VERSION);

  const plugin: VibeTunnelsVibePlugin = {
    capabilities: {
      storage: "rw",
      subprocess: true,
      telemetry: true,
    },
    name: PROVIDER_NAME,
    version: PLUGIN_VERSION,
    description: "VibeTunnels frp-based tunnel provider",
    tags: ["backend", "provider"],
    // The agent reaches /prereqs/status and /prereqs/install only under the
    // plugin's own prefix; without one it treats the plugin as needing nothing
    // and never downloads frpc.
    apiPrefix: "/api/tunnel-vibetunnels",
    // The agent adds this to its tunnel-URL allow-list at registration, so the
    // thin agent never hardcodes a vibetunnels domain in its url-security layer.
    tunnelDomainSuffixes: [".vibetunnels.com"],

    prerequisites: [FRPC_PREREQ],

    providers: {},

    createRoutes: () => createPrereqsRoutes(),

    onServerStart: undefined,
    onServerStop: undefined,
  };

  const lifecycle = createLifecycleHooks({
    name: PROVIDER_NAME,
    telemetryEventName: "tunnel.provider.ready",
    onInit: async (hostServices: HostServices) => {
      const log = new BoundLogger(hostServices.logger, PROVIDER_NAME);

      provider = new VibeTunnelsProvider(hostServices);
      plugin.providers = { tunnel: provider };

      telemetry.emit("tunnel.provider.ready", { provider: "vibetunnels" });

      // Health-check (don't fail startup — surface via getCapabilities).
      const health = await provider.healthCheck();
      if (!health.ok) {
        log.warn(`frpc not available: ${health.message ?? "unknown"}`);
      } else {
        log.info(`frpc ready: ${JSON.stringify(health.details ?? {})}`);
      }

      await provider.resumeOrphanedTunnels();

      // Auto-register with the host's service registry. The agent's
      // runtime registry exposes `registerProvider(type, provider, name)`,
      // a richer surface than the SDK's neutral `registerService(type,
      // name, instance)`. The SDK's ProviderRegistry façade calls
      // `registerService` underneath which the agent forwards through.
      const providers = new ProviderRegistry(hostServices);
      providers.registerProvider("tunnel", PROVIDER_NAME, provider);
    },
    onShutdown: async () => {
      if (!provider) return;
      await provider.stopAll();
      provider = null;
    },
    // `vibe nuke` runs this while the daemon is still up, so the provider
    // singleton + its in-memory process map are reachable. Force-reap every
    // frpc subprocess this provider spawned and wipe its storage namespace.
    // Unlike onShutdown, nuke ALWAYS does the FULL teardown (it never just
    // detaches/preserves) — `nukeAll` kills processes AND clears persisted
    // tunnel/session state. The agent never names frpc; that knowledge
    // lives here.
    onNuke: async (_hostServices, ctx) => {
      if (!provider) return { notes: ["tunnel provider not initialised"] };
      if (ctx.dryRun) {
        return { reaped: ["frpc tunnels + tunnel-vibetunnels storage"] };
      }
      await provider.nukeAll();
      provider = null;
      return { reaped: ["frpc tunnels + tunnel-vibetunnels storage"] };
    },
  });

  plugin.onServerStart = lifecycle.onServerStart;
  plugin.onServerStop = lifecycle.onServerStop;
  plugin.onNuke = lifecycle.onNuke;

  return plugin;
};

export {
  formatFrpcInstallMessage,
  manualFrpcInstallCommand,
  resolveFrpcBinarySync,
} from "./frpc-binary.js";
export { VibeTunnelsProvider } from "./provider.js";
export * from "./types.js";
