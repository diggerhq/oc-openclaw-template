/**
 * Provision an employee's OpenClaw sandbox by forking from a checkpoint.
 *
 * Usage:
 *   npx tsx src/provision-from-checkpoint.ts \
 *     --checkpoint-id <id> \
 *     --employee-id emp-001 \
 *     --anthropic-api-key "sk-ant-..." \
 *     [--model "anthropic/claude-sonnet-4-6"] \
 *     [--tg-bot-token "123456:ABC..."] \
 *     [--tg-user-id "987654321"] \
 *     [--timeout 600]
 */

import crypto from "node:crypto";
import { Sandbox } from "@opencomputer/sdk";
import {
  OC_API_URL,
  OC_API_KEY,
  GATEWAY_PORT,
  DEFAULT_TIMEOUT_SECS,
  requireEnv,
  parseArgs,
} from "./config.js";
import { upsertEntry, getEntry } from "./registry.js";

const OC_BIN = "PATH=$HOME/npm-global/bin:$PATH";

async function main() {
  const apiKey = OC_API_KEY || requireEnv("OPENCOMPUTER_API_KEY");
  const args = parseArgs(process.argv.slice(2));

  const checkpointId = args["checkpoint-id"];
  const employeeId = args["employee-id"];
  const anthropicKey = args["anthropic-api-key"];
  const model = args["model"] ?? "anthropic/claude-sonnet-4-6";
  const tgBotToken = args["tg-bot-token"];
  const tgUserId = args["tg-user-id"];
  const timeout = parseInt(args["timeout"] ?? String(DEFAULT_TIMEOUT_SECS));

  if (!checkpointId || !employeeId || !anthropicKey) {
    console.error("Usage: provision-from-checkpoint.ts --checkpoint-id <id> --employee-id <id> --anthropic-api-key <key>");
    process.exit(1);
  }

  const existing = getEntry(employeeId);
  if (existing) {
    console.error(`Employee ${employeeId} already has sandbox ${existing.sandboxId}`);
    process.exit(1);
  }

  console.log(`Provisioning OpenClaw for employee: ${employeeId}`);
  console.log(`  Checkpoint: ${checkpointId}`);
  console.log(`  Model: ${model}`);
  if (tgBotToken) console.log("  Telegram: will configure");
  else console.log("  Telegram: skipped (configure later with configure-telegram.ts)");
  console.log();

  // ── Step 1: Fork from checkpoint ────────────────────────────────────
  console.log("Forking from checkpoint...");
  let t0 = Date.now();
  const sandbox = await Sandbox.createFromCheckpoint(checkpointId, {
    apiKey,
    apiUrl: OC_API_URL,
    timeout,
  });
  console.log(`  Sandbox ID: ${sandbox.sandboxId} (${Date.now() - t0}ms)`);

  try {
    // ── Step 2: Write openclaw.json config ──────────────────────────────
    const gatewayToken = crypto.randomBytes(24).toString("hex");
    console.log("Writing OpenClaw config...");

    const config: Record<string, any> = {
      agents: {
        defaults: {
          model: { primary: model },
          workspace: "/home/sandbox/.openclaw/workspace",
          memorySearch: { enabled: false },
        },
      },
      gateway: {
        mode: "local",
        port: GATEWAY_PORT,
        bind: "loopback",
        auth: { mode: "token", token: gatewayToken },
        reload: { mode: "hybrid" },
        http: {
          endpoints: {
            chatCompletions: { enabled: true },
          },
        },
      },
      tools: {
        exec: { security: "full", ask: "off" },
        elevated: { enabled: true },
      },
    };

    if (tgBotToken && tgUserId) {
      config.channels = {
        telegram: {
          enabled: true,
          botToken: tgBotToken,
          dmPolicy: "allowlist",
          allowFrom: [tgUserId],
        },
      };
    }

    t0 = Date.now();
    await sandbox.files.write(
      "/home/sandbox/.openclaw/openclaw.json",
      JSON.stringify(config, null, 2),
    );
    console.log(`  openclaw.json written (${Date.now() - t0}ms)`);

    t0 = Date.now();
    await sandbox.files.write(
      "/home/sandbox/.openclaw/env",
      `export ANTHROPIC_API_KEY="${anthropicKey}"\n`,
    );
    console.log(`  env written (${Date.now() - t0}ms)`);

    // dirs, permissions, and doctor --fix are pre-baked into the snapshot

    // ── Step 3: Start the gateway ───────────────────────────────────────
    console.log("Starting OpenClaw gateway...");
    t0 = Date.now();
    const startResult = await sandbox.exec.run("~/start-openclaw.sh", { timeout: 45 });
    if (startResult.exitCode !== 0) {
      const logResult = await sandbox.exec.run(
        "cat ~/.openclaw/gateway.log 2>/dev/null | tail -50",
        { timeout: 5 },
      );
      const details = [
        startResult.stdout && `stdout: ${startResult.stdout.slice(-500)}`,
        startResult.stderr && `stderr: ${startResult.stderr.slice(-500)}`,
        logResult.stdout && `gateway.log: ${logResult.stdout.slice(-500)}`,
      ]
        .filter(Boolean)
        .join("\n");
      throw new Error(
        `Gateway start failed (exit ${startResult.exitCode}):\n${details || "(no output captured)"}`,
      );
    }
    console.log(`  Gateway is running (${Date.now() - t0}ms)`);

    // ── Step 4: Verify gateway status ───────────────────────────────────
    console.log("Verifying gateway status...");
    const statusResult = await sandbox.exec.run(`${OC_BIN} openclaw gateway status`, { timeout: 10 });
    const gatewayOk = statusResult.exitCode === 0;
    if (!gatewayOk) {
      console.warn("  Warning: gateway status check failed, may still be starting");
    } else {
      console.log("  Status: OK");
    }

    // Gateway is loopback-only — no preview URL needed.

    // ── Step 5: Register in fleet ───────────────────────────────────────
    const now = new Date().toISOString();
    upsertEntry({
      employeeId,
      sandboxId: sandbox.sandboxId,
      status: "running",
      gatewayToken,
      telegramConfigured: !!(tgBotToken && tgUserId),
      version: "latest",
      createdAt: now,
      lastHealthCheck: now,
      lastHealthStatus: gatewayOk ? "healthy" : "unknown",
    });

    // ── Done ────────────────────────────────────────────────────────────
    console.log("\n--- Provisioning Complete ---");
    console.log(`  Employee:     ${employeeId}`);
    console.log(`  Sandbox:      ${sandbox.sandboxId}`);
    console.log(`  Model:        ${model}`);
    console.log(`  Telegram:     ${tgBotToken ? "configured" : "not configured"}`);
    console.log(`  Timeout:      ${timeout}s (auto-hibernates when idle)`);
    if (!tgBotToken) {
      console.log(`\n  To add Telegram later:\n    npx tsx src/configure-telegram.ts --employee-id ${employeeId} --tg-bot-token <token> --tg-user-id <id>`);
    }
  } catch (err) {
    console.error(`\nProvisioning failed, cleaning up sandbox ${sandbox.sandboxId}...`);
    await sandbox.kill().catch(() => {});
    throw err;
  }
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
