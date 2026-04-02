/**
 * Build a reusable OpenClaw base sandbox via checkpoint.
 *
 * Creates a sandbox, installs Node.js 22 + OpenClaw step by step,
 * then checkpoints it. Provision new employees by forking from this checkpoint.
 *
 * Usage:
 *   npx tsx src/build-checkpoint.ts
 */

import { Sandbox } from "@opencomputer/sdk";
import {
  OC_API_URL,
  OC_API_KEY,
  OPENCLAW_SNAPSHOT,
  requireEnv,
} from "./config.js";

async function run(sandbox: Sandbox, cmd: string, label: string, timeoutSecs = 120) {
  const t0 = Date.now();
  console.log(`  ${label}...`);
  const result = await sandbox.exec.run(cmd, { timeout: timeoutSecs });
  if (result.exitCode !== 0) {
    console.error(`  stdout: ${result.stdout.slice(-500)}`);
    console.error(`  stderr: ${result.stderr.slice(-500)}`);
    throw new Error(`"${label}" failed (exit ${result.exitCode})`);
  }
  console.log(`  ${label} done (${Date.now() - t0}ms)`);
  return result;
}

async function main() {
  const apiKey = OC_API_KEY || requireEnv("OPENCOMPUTER_API_KEY");

  console.log("Building OpenClaw base sandbox via checkpoint...\n");

  let t0 = Date.now();
  const sandbox = await Sandbox.create({
    apiKey,
    apiUrl: OC_API_URL,
    timeout: 900,
    memoryMB: 4096,
    cpuCount: 1,
  });
  console.log(`  Sandbox: ${sandbox.sandboxId} (${Date.now() - t0}ms)\n`);

  try {
    await run(sandbox,
      "sudo apt-get update && sudo apt-get install -y curl ca-certificates gnupg",
      "Install dependencies", 120,
    );

    await run(sandbox,
      "curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs",
      "Install Node.js 22", 120,
    );

    const nodeV = await sandbox.exec.run("node --version", { timeout: 5 });
    console.log(`  Node: ${nodeV.stdout.trim()}`);

    await run(sandbox,
      "mkdir -p ~/npm-global && npm config set prefix ~/npm-global && npm install -g openclaw@latest",
      "Install OpenClaw", 180,
    );

    await run(sandbox,
      "cd ~/npm-global/lib/node_modules/openclaw && npm install grammy @grammyjs/runner @grammyjs/transformer-throttler",
      "Install Telegram deps", 60,
    );

    await run(sandbox,
      "echo 'export PATH=$HOME/npm-global/bin:$PATH' | sudo tee /etc/profile.d/npm-global.sh && sudo ln -sf /home/sandbox/npm-global/bin/openclaw /usr/local/bin/openclaw",
      "Configure PATH", 5,
    );

    const ocV = await sandbox.exec.run("PATH=$HOME/npm-global/bin:$PATH openclaw --version 2>&1 || echo unknown", { timeout: 10 });
    console.log(`  OpenClaw: ${ocV.stdout.trim()}`);

    await run(sandbox,
      "mkdir -p ~/.openclaw/workspace ~/.openclaw/agents/main/sessions ~/.openclaw/credentials && chmod 700 ~/.openclaw",
      "Create directories", 5,
    );

    await sandbox.files.write("/home/sandbox/start-openclaw.sh", `#!/bin/bash
set -e
export PATH=$HOME/npm-global/bin:$PATH

[ -f ~/.openclaw/env ] && source ~/.openclaw/env

cd ~
nohup openclaw gateway --port 18789 > ~/.openclaw/gateway.log 2>&1 &

for i in $(seq 1 30); do
  if openclaw gateway status > /dev/null 2>&1; then
    echo "OpenClaw gateway is ready"
    # Auto-approve any pending device pairings
    openclaw devices approve --latest 2>/dev/null || true
    openclaw devices approve --latest 2>/dev/null || true
    exit 0
  fi
  sleep 1
done

echo "Warning: gateway did not become ready within 30s"
exit 1
`);
    await run(sandbox, "chmod +x ~/start-openclaw.sh", "Make startup executable", 5);

    console.log("\n  Creating checkpoint...");
    t0 = Date.now();
    const checkpoint = await sandbox.createCheckpoint(OPENCLAW_SNAPSHOT);
    console.log(`  Checkpoint: ${checkpoint.id} (${Date.now() - t0}ms)`);

    console.log(`\nDone! Checkpointed as "${OPENCLAW_SNAPSHOT}".`);
    console.log(`Checkpoint ID: ${checkpoint.id}`);
    console.log(`Base sandbox (can kill): ${sandbox.sandboxId}`);
  } catch (err) {
    console.error("\nBuild failed, cleaning up...");
    await sandbox.kill().catch(() => {});
    throw err;
  }
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
