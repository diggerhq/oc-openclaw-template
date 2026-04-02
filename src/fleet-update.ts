/**
 * Rolling update of OpenClaw across the fleet.
 *
 * Updates one sandbox at a time, verifying health after each.
 * Stops on first failure to prevent fleet-wide breakage.
 *
 * Usage:
 *   npx tsx src/fleet-update.ts --version latest
 *   npx tsx src/fleet-update.ts --version 2026.3.28
 *   npx tsx src/fleet-update.ts --config "agents.defaults.model.primary=anthropic/claude-sonnet-4-6"
 */

import { Sandbox } from "@opencomputer/sdk";
import { OC_API_URL, OC_API_KEY, requireEnv, parseArgs } from "./config.js";
import { loadRegistry, upsertEntry } from "./registry.js";

async function main() {
  const apiKey = OC_API_KEY || requireEnv("OPENCOMPUTER_API_KEY");
  const args = parseArgs(process.argv.slice(2));

  const version = args["version"];
  const configChange = args["config"];

  if (!version && !configChange) {
    console.error("Usage:");
    console.error("  fleet-update.ts --version latest          # Update OpenClaw version");
    console.error('  fleet-update.ts --config "key=value"      # Push config change');
    process.exit(1);
  }

  const registry = loadRegistry();
  const active = registry.claws.filter((c) => c.status !== "stopped");

  if (active.length === 0) {
    console.log("No active claws in fleet.");
    return;
  }

  console.log(`Rolling update across ${active.length} claws...\n`);

  let succeeded = 0;
  let failed = 0;

  for (const entry of active) {
    console.log(`Updating ${entry.employeeId} (${entry.sandboxId})...`);

    try {
      const sandbox = await Sandbox.connect(entry.sandboxId, { apiKey, apiUrl: OC_API_URL });

      // Wake if hibernated
      const running = await sandbox.isRunning();
      if (!running) {
        console.log("  Waking sandbox...");
        await sandbox.wake();
      }

      if (version) {
        // ── Version update ───────────────────────────────────────────
        const pkg = version === "latest" ? "openclaw" : `openclaw@${version}`;
        console.log(`  Installing ${pkg}...`);
        const installResult = await sandbox.exec.run(`npm install -g ${pkg}`, { timeout: 120 });
        if (installResult.exitCode !== 0) {
          throw new Error(`npm install failed: ${installResult.stderr}`);
        }

        // Restart gateway
        console.log("  Restarting gateway...");
        await sandbox.exec.run("openclaw gateway restart", { timeout: 30 });

        // Wait for health
        let healthy = false;
        for (let i = 0; i < 15; i++) {
          const health = await sandbox.exec.run("curl -sf http://localhost:18789/readyz", { timeout: 5 });
          if (health.exitCode === 0) {
            healthy = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 2000));
        }

        if (!healthy) {
          throw new Error("Gateway did not become ready after update");
        }

        entry.version = version === "latest" ? `latest (updated ${new Date().toISOString()})` : version;
        console.log("  Updated and healthy");
      }

      if (configChange) {
        // ── Config change (hot-reload, no restart needed) ────────────
        const [key, value] = configChange.split("=", 2);
        if (!key || !value) {
          throw new Error(`Invalid config format: ${configChange}. Expected key=value`);
        }
        console.log(`  Setting ${key}=${value}...`);
        const configResult = await sandbox.exec.run(`openclaw config set ${key} "${value}"`, { timeout: 10 });
        if (configResult.exitCode !== 0) {
          throw new Error(`Config set failed: ${configResult.stderr}`);
        }
        console.log("  Config updated (hot-reloaded)");
      }

      entry.lastHealthCheck = new Date().toISOString();
      entry.lastHealthStatus = "healthy";
      entry.status = "running";
      upsertEntry(entry);
      succeeded++;
    } catch (err: any) {
      console.error(`  FAILED: ${err.message}`);
      entry.lastHealthCheck = new Date().toISOString();
      entry.lastHealthStatus = `update-failed: ${err.message}`;
      upsertEntry(entry);
      failed++;

      console.error(`\nStopping rolling update after failure on ${entry.employeeId}.`);
      console.error("Fix the issue and re-run to continue.");
      break;
    }
  }

  console.log(`\nRolling update complete: ${succeeded} succeeded, ${failed} failed, ${active.length - succeeded - failed} skipped`);
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
