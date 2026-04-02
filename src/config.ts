/**
 * Shared configuration for the managed OpenClaw fleet.
 */

export const OC_API_URL =
  process.env.OPENCOMPUTER_API_URL ?? "https://app.opencomputer.dev";
export const OC_API_KEY = process.env.OPENCOMPUTER_API_KEY ?? "";

/** Name of the pre-built snapshot with OpenClaw + Node.js + Caddy installed */
export const OPENCLAW_SNAPSHOT = "openclaw-template";

/** Default idle timeout in seconds before sandbox auto-hibernates */
export const DEFAULT_TIMEOUT_SECS = 600; // 10 minutes

/** Default sandbox resources (must match valid tier: 1/4096, 2/8192, 4/16384, 8/32768, 16/65536) */
export const DEFAULT_CPU = 1;
export const DEFAULT_MEMORY_MB = 4096;

/** OpenClaw gateway port inside the sandbox */
export const GATEWAY_PORT = 18789;

/** Local fleet registry file */
export const REGISTRY_PATH = new URL("../fleet-registry.json", import.meta.url)
  .pathname;

export function requireEnv(name: string): string {
  const val = process.env[name];
  if (!val) {
    console.error(`Error: ${name} environment variable is required`);
    process.exit(1);
  }
  return val;
}

export function parseArgs(argv: string[]): Record<string, string> {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      const key = argv[i].slice(2);
      const val =
        argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : "true";
      args[key] = val;
      if (val !== "true") i++;
    }
  }
  return args;
}
