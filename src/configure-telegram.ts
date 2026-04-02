/**
 * Configure Telegram for an existing employee's OpenClaw sandbox.
 *
 * Usage:
 *   npx tsx src/configure-telegram.ts \
 *     --employee-id emp-001 \
 *     --tg-bot-token "123456:ABC..." \
 *     --tg-user-id "987654321" \
 *     [--dm-policy allowlist]
 */

import { Sandbox } from "@opencomputer/sdk";
import { OC_API_URL, OC_API_KEY, requireEnv, parseArgs } from "./config.js";
import { getEntry, upsertEntry } from "./registry.js";

async function main() {
  const apiKey = OC_API_KEY || requireEnv("OPENCOMPUTER_API_KEY");
  const args = parseArgs(process.argv.slice(2));

  const employeeId = args["employee-id"];
  const tgBotToken = args["tg-bot-token"];
  const tgUserId = args["tg-user-id"];
  const dmPolicy = args["dm-policy"] ?? "allowlist";

  if (!employeeId || !tgBotToken || !tgUserId) {
    console.error("Usage: configure-telegram.ts --employee-id <id> --tg-bot-token <token> --tg-user-id <id>");
    process.exit(1);
  }

  const entry = getEntry(employeeId);
  if (!entry) {
    console.error(`Employee ${employeeId} not found in registry. Provision first.`);
    process.exit(1);
  }

  console.log(`Configuring Telegram for ${employeeId} (sandbox: ${entry.sandboxId})...`);

  const sandbox = await Sandbox.connect(entry.sandboxId, { apiKey, apiUrl: OC_API_URL });

  // Wake sandbox if hibernated
  if (entry.status === "hibernated") {
    console.log("  Waking sandbox...");
    await sandbox.wake();
  }

  // Use openclaw config set -- these hot-reload, no gateway restart needed
  const commands = [
    `openclaw config set channels.telegram.enabled true`,
    `openclaw config set channels.telegram.botToken "${tgBotToken}"`,
    `openclaw config set channels.telegram.allowFrom '["${tgUserId}"]'`,
    `openclaw config set channels.telegram.dmPolicy ${dmPolicy}`,
  ];

  for (const cmd of commands) {
    const result = await sandbox.exec.run(cmd, { timeout: 10 });
    if (result.exitCode !== 0) {
      console.error(`  Failed: ${cmd}`);
      console.error(`  ${result.stderr}`);
      process.exit(1);
    }
  }

  // Validate with doctor
  const doctor = await sandbox.exec.run("openclaw doctor 2>&1 || true", { timeout: 15 });
  if (doctor.stdout.trim()) {
    console.log(`  Doctor: ${doctor.stdout.trim().split("\n")[0]}`);
  }

  // Update registry
  entry.telegramConfigured = true;
  upsertEntry(entry);

  console.log("Telegram configured successfully (hot-reloaded, no restart needed).");
  console.log(`  Bot token: set`);
  console.log(`  DM policy: ${dmPolicy}`);
  console.log(`  Allowed:   [${tgUserId}]`);
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
