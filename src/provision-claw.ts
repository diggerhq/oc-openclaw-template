/**
 * Provision a single employee's OpenClaw sandbox.
 *
 * Creates an isolated OpenClaw instance from the pre-built snapshot,
 * writes the openclaw.json config, starts the gateway, and exposes it
 * via HTTPS preview URL.
 *
 * Telegram is optional -- configure it later with configure-telegram.ts.
 *
 * Usage:
 *   npx tsx src/provision-claw.ts \
 *     --employee-id emp-001 \
 *     --anthropic-api-key "sk-ant-..." \
 *     [--model "anthropic/claude-sonnet-4-6"] \
 *     [--tg-bot-token "123456:ABC..."] \
 *     [--tg-user-id "987654321"] \
 *     [--timeout 600] \
 *     [--memory 4096]
 */

import crypto from "node:crypto";
import { Sandbox } from "@opencomputer/sdk";
import {
  OC_API_URL,
  OC_API_KEY,
  OPENCLAW_SNAPSHOT,
  DEFAULT_TIMEOUT_SECS,
  DEFAULT_MEMORY_MB,
  DEFAULT_CPU,
  GATEWAY_PORT,
  requireEnv,
  parseArgs,
} from "./config.js";
import { upsertEntry, getEntry } from "./registry.js";

const OC_BIN = "PATH=$HOME/npm-global/bin:$PATH";

async function main() {
  const apiKey = OC_API_KEY || requireEnv("OPENCOMPUTER_API_KEY");
  const args = parseArgs(process.argv.slice(2));

  const employeeId = args["employee-id"];
  const anthropicKey = args["anthropic-api-key"];
  const model = args["model"] ?? "anthropic/claude-sonnet-4-6";
  const tgBotToken = args["tg-bot-token"];
  const tgUserId = args["tg-user-id"];
  const timeout = parseInt(args["timeout"] ?? String(DEFAULT_TIMEOUT_SECS));
  const memoryMB = parseInt(args["memory"] ?? String(DEFAULT_MEMORY_MB));

  if (!employeeId || !anthropicKey) {
    console.error(
      "Usage: provision-claw.ts --employee-id <id> --anthropic-api-key <key>",
    );
    process.exit(1);
  }

  // Check if already provisioned
  const existing = getEntry(employeeId);
  if (existing) {
    console.error(
      `Employee ${employeeId} already has sandbox ${existing.sandboxId}`,
    );
    console.error("Kill it first or use a different employee-id.");
    process.exit(1);
  }

  console.log(`Provisioning OpenClaw for employee: ${employeeId}`);
  console.log(`  Memory: ${memoryMB}MB, Timeout: ${timeout}s, Model: ${model}`);
  if (tgBotToken) console.log("  Telegram: will configure");
  else
    console.log(
      "  Telegram: skipped (configure later with configure-telegram.ts)",
    );
  console.log();

  // ── Step 1: Create sandbox from snapshot ────────────────────────────
  console.log("Creating sandbox from snapshot...");
  let t0 = Date.now();
  const sandbox = await Sandbox.create({
    apiKey,
    apiUrl: OC_API_URL,
    snapshot: OPENCLAW_SNAPSHOT,
    timeout,
    cpuCount: DEFAULT_CPU,
    memoryMB,
    metadata: {
      employeeId,
      service: "openclaw",
    },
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

    // Add Telegram channel if provided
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

    let t0 = Date.now();
    await sandbox.files.write(
      "/home/sandbox/.openclaw/openclaw.json",
      JSON.stringify(config, null, 2),
    );
    console.log(`  openclaw.json written (${Date.now() - t0}ms)`);

    // Write env file — OpenClaw gateway reads API keys from env, not the secret store.
    // The secret store handles egress security (sealed proxy).
    t0 = Date.now();
    await sandbox.files.write(
      "/home/sandbox/.openclaw/env",
      `export ANTHROPIC_API_KEY="${anthropicKey}"\n`,
    );
    console.log(`  env written (${Date.now() - t0}ms)`);

    // dirs, permissions, and doctor --fix are pre-baked into the snapshot.

    // ── Step 3: Start the gateway ───────────────────────────────────────
    console.log("Starting OpenClaw gateway...");
    const startResult = await sandbox.exec.run("~/start-openclaw.sh", {
      timeout: 300,
    });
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
    console.log("  Gateway is running");

    // ── Step 4: Verify with openclaw gateway status ─────────────────────
    console.log("Verifying gateway status...");
    const statusResult = await sandbox.exec.run(
      `${OC_BIN} openclaw gateway status`,
      { timeout: 10 },
    );
    const gatewayOk = statusResult.exitCode === 0;
    if (!gatewayOk) {
      console.warn(
        "  Warning: gateway status check failed, may still be starting",
      );
    } else {
      console.log("  Status: OK");
    }

    // ── Step 4b: Auto-approve pending device pairings ───────────────────
    console.log("Approving device pairings...");
    await sandbox.exec.run(
      `${OC_BIN} openclaw devices approve --latest 2>&1 || true`,
      { timeout: 10 },
    );
    // Retry in case multiple pending
    await sandbox.exec.run(
      `${OC_BIN} openclaw devices approve --latest 2>&1 || true`,
      { timeout: 10 },
    );
    console.log("  Devices approved");

    // Gateway is loopback-only — no preview URL needed.
    // Chat access is via the proxy server (chat-server.ts).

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
    console.log(
      `  Telegram:     ${tgBotToken ? "configured" : "not configured"}`,
    );
    console.log(`  Timeout:      ${timeout}s (auto-hibernates when idle)`);
    if (!tgBotToken) {
      console.log(
        `\n  To add Telegram later:\n    npx tsx src/configure-telegram.ts --employee-id ${employeeId} --tg-bot-token <token> --tg-user-id <id>`,
      );
    }
  } catch (err) {
    console.error(
      `\nProvisioning failed, cleaning up sandbox ${sandbox.sandboxId}...`,
    );
    await sandbox.kill().catch(() => {});
    throw err;
  }
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
