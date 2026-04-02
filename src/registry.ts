/**
 * Simple JSON-file fleet registry.
 * Tracks which employees have sandboxes and their configuration.
 * Replace with DynamoDB/PG for production use.
 */

import { readFileSync, writeFileSync, existsSync } from "fs";
import { REGISTRY_PATH } from "./config.js";

export interface ClawEntry {
  employeeId: string;
  sandboxId: string;
  status: "running" | "hibernated" | "stopped" | "error";
  gatewayToken: string;
  gatewayUrl?: string;
  telegramConfigured: boolean;
  version?: string;
  createdAt: string;
  lastHealthCheck?: string;
  lastHealthStatus?: string;
}

export interface FleetRegistry {
  claws: ClawEntry[];
}

export function loadRegistry(): FleetRegistry {
  if (!existsSync(REGISTRY_PATH)) {
    return { claws: [] };
  }
  return JSON.parse(readFileSync(REGISTRY_PATH, "utf-8"));
}

export function saveRegistry(registry: FleetRegistry): void {
  writeFileSync(REGISTRY_PATH, JSON.stringify(registry, null, 2) + "\n");
}

export function getEntry(employeeId: string): ClawEntry | undefined {
  const registry = loadRegistry();
  return registry.claws.find((c) => c.employeeId === employeeId);
}

export function upsertEntry(entry: ClawEntry): void {
  const registry = loadRegistry();
  const idx = registry.claws.findIndex((c) => c.employeeId === entry.employeeId);
  if (idx >= 0) {
    registry.claws[idx] = entry;
  } else {
    registry.claws.push(entry);
  }
  saveRegistry(registry);
}

export function removeEntry(employeeId: string): void {
  const registry = loadRegistry();
  registry.claws = registry.claws.filter((c) => c.employeeId !== employeeId);
  saveRegistry(registry);
}
