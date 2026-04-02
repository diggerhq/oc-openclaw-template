# Managed OpenClaw on OpenComputer

Run isolated, per-employee OpenClaw instances inside OpenComputer sandboxes instead of raw EC2 instances.

## Why OpenComputer instead of EC2?

| Concern | EC2 Approach | OpenComputer Approach |
|---------|-------------|----------------------|
| Provisioning | Golden AMI + user-data scripts | `Sandbox.create()` with declarative `Image` |
| Time to ready | 2-5 minutes (boot + provision) | Seconds (from snapshot) |
| Isolation | Instance-level | VM-level (KVM) -- same security, less ops |
| Scaling | Launch/terminate EC2 + Elastic IP | `Sandbox.create()` / `sandbox.kill()` |
| Hibernation | Stop instance ($0 compute, pay EBS) | `sandbox.hibernate()` -- free, instant wake |
| Secrets | SSM Parameter Store | `SecretStore` with encrypted-at-rest + egress allowlist |
| Fleet updates | SSM Run Command batches | `sandbox.exec.run("npm i -g openclaw@latest")` |
| Health checks | Lambda + CloudWatch | Direct `sandbox.exec.run("openclaw health --json")` |
| Cost control | EventBridge start/stop schedules | Auto-hibernate on idle timeout |
| State backup | EBS snapshots | Checkpoints (instant, forkable) |
| Networking | Elastic IP + Caddy + nip.io | Preview URLs (built-in HTTPS, zero config) |

## Architecture

```
         Management Script / API
         (provision-claw.ts)
                 |
                 v
          OpenComputer API
          (sandbox lifecycle)
                 |
    +------------+------------+
    |            |            |
+---+---+  +----+---+  +----+---+
| Sandbox|  | Sandbox|  | Sandbox|
| emp-001|  | emp-002|  | emp-N  |
|        |  |        |  |        |
|OpenClaw|  |OpenClaw|  |OpenClaw|
+--------+  +--------+  +--------+
    |            |            |
 TG Bot 1   TG Bot 2    TG Bot N
```

## Phases

### Phase 1: Scripted Provisioning (Start Here)
- Build a reusable OpenClaw snapshot (golden image equivalent)
- Single-command provisioning per employee
- Secrets stored in OpenComputer SecretStore (encrypted, egress-restricted)
- HTTPS via Preview URLs (zero DNS/Caddy management)

### Phase 2: Fleet Management
- Registry in `fleet-registry.json` (upgrade to DynamoDB/PG later)
- Health monitoring via `fleet-health.ts`
- Fleet-wide commands via `sandbox.exec.run()`
- Cost control via auto-hibernate (idle timeout)

### Phase 3: Operational Maturity
- Rolling updates with health-gated rollback
- Config hot-reload via `openclaw config set`
- Checkpoint-based backup and instant fork for new employees
- Management API wrapping all operations

## Quick Start

```bash
# Install dependencies
npm install

# Set environment
export OPENCOMPUTER_API_KEY="your-api-key"
export OPENCOMPUTER_API_URL="https://app.opencomputer.dev"  # or your self-hosted URL

# 1. Build the OpenClaw snapshot (one-time, ~2 min)
npx tsx src/build-snapshot.ts

# 2. Provision an employee claw (Telegram is optional)
npx tsx src/provision-claw.ts \
  --employee-id emp-001 \
  --anthropic-api-key "sk-ant-..."

# 3. (Optional) Add Telegram later
npx tsx src/configure-telegram.ts \
  --employee-id emp-001 \
  --tg-bot-token "123456:ABC..." \
  --tg-user-id "987654321"

# 4. (Optional) Create encrypted secret store for an employee
npx tsx src/manage-secrets.ts create \
  --employee-id emp-001 \
  --anthropic-api-key "sk-ant-..."

# 5. Check fleet health
npx tsx src/fleet-health.ts

# 6. Run fleet-wide update
npx tsx src/fleet-update.ts --version latest
```

## Files

| File | Purpose |
|------|---------|
| `src/build-snapshot.ts` | Build a reusable OpenClaw snapshot (golden image equivalent) |
| `src/provision-claw.ts` | Provision a single employee's OpenClaw sandbox |
| `src/fleet-health.ts` | Health check all running claws |
| `src/fleet-update.ts` | Rolling update across the fleet |
| `src/manage-secrets.ts` | Create/update secret stores for employees |
| `src/configure-telegram.ts` | Add Telegram to an existing claw |
| `src/registry.ts` | Fleet registry helpers (read/write `fleet-registry.json`) |
| `src/config.ts` | Shared configuration and constants |

## Key Risks & Mitigations

| Risk | Mitigation |
|------|-----------|
| Telegram bot creation doesn't scale (BotFather is manual) | Pre-create bots in batches, store tokens in SecretStore |
| Shared Anthropic key hits rate limits | Use per-employee keys or OpenClaw's auth-profile rotation |
| Sandbox sprawl costs | Auto-hibernate on idle (default 5 min), configurable timeout |
| Config drift across fleet | All config via provisioning params + `fleet-update.ts` |
| Sandbox eviction | Checkpoints preserve full state; auto-restore on wake |
