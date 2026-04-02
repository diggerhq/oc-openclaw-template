/**
 * Health check all OpenClaw sandboxes in the fleet.
 *
 * Usage:
 *   npx tsx src/fleet-health.ts [--verbose]
 */

import { Sandbox } from "@opencomputer/sdk";
import { OC_API_URL, OC_API_KEY, requireEnv, parseArgs } from "./config.js";
import { loadRegistry, upsertEntry, type ClawEntry } from "./registry.js";

async function checkHealth(entry: ClawEntry, apiKey: string, verbose: boolean): Promise<void> {
  const now = new Date().toISOString();

  try {
    const sandbox = await Sandbox.connect(entry.sandboxId, { apiKey, apiUrl: OC_API_URL });
    const running = await sandbox.isRunning();

    if (!running) {
      entry.status = "hibernated";
      entry.lastHealthCheck = now;
      entry.lastHealthStatus = "hibernated";
      console.log(`  ${entry.employeeId}: hibernated`);
      return;
    }

    // Check gateway status via OpenClaw CLI
    const statusResult = await sandbox.exec.run("openclaw gateway status 2>&1", { timeout: 10 });

    entry.status = "running";
    entry.lastHealthCheck = now;

    if (statusResult.exitCode === 0) {
      entry.lastHealthStatus = "healthy";
      console.log(`  ${entry.employeeId}: healthy`);
      if (verbose) {
        console.log(`    ${statusResult.stdout.trim()}`);
      }
    } else {
      entry.lastHealthStatus = "degraded";
      console.log(`  ${entry.employeeId}: DEGRADED (gateway not responding)`);
      if (verbose) {
        console.log(`    ${statusResult.stdout.trim() || statusResult.stderr.trim()}`);
      }
    }

    // Run doctor for deeper diagnostics
    if (verbose) {
      const doctorResult = await sandbox.exec.run("openclaw doctor 2>&1 || true", { timeout: 15 });
      if (doctorResult.stdout.trim()) {
        for (const line of doctorResult.stdout.trim().split("\n")) {
          console.log(`    doctor: ${line}`);
        }
      }
    }
  } catch (err: any) {
    entry.status = "error";
    entry.lastHealthCheck = now;
    entry.lastHealthStatus = `error: ${err.message}`;
    console.log(`  ${entry.employeeId}: ERROR - ${err.message}`);
  }

  upsertEntry(entry);
}

async function main() {
  const apiKey = OC_API_KEY || requireEnv("OPENCOMPUTER_API_KEY");
  const args = parseArgs(process.argv.slice(2));
  const verbose = args["verbose"] === "true";

  const registry = loadRegistry();
  if (registry.claws.length === 0) {
    console.log("No claws in fleet registry.");
    return;
  }

  console.log(`Fleet health check (${registry.claws.length} claws):\n`);

  // Run health checks concurrently (batches of 10)
  const batchSize = 10;
  for (let i = 0; i < registry.claws.length; i += batchSize) {
    const batch = registry.claws.slice(i, i + batchSize);
    await Promise.all(batch.map((entry) => checkHealth(entry, apiKey, verbose)));
  }

  // Summary
  const healthy = registry.claws.filter((c) => c.lastHealthStatus === "healthy").length;
  const hibernated = registry.claws.filter((c) => c.lastHealthStatus === "hibernated").length;
  const degraded = registry.claws.filter((c) => c.lastHealthStatus === "degraded").length;
  const errors = registry.claws.filter((c) => c.lastHealthStatus?.startsWith("error")).length;

  console.log(`\nSummary: ${healthy} healthy, ${hibernated} hibernated, ${degraded} degraded, ${errors} errors`);
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
