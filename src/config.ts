import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { unwreckHome } from "./paths.js";

export interface Config {
  /** Deny (instead of only flagging) commands that change things unwreck can't restore. */
  blockRisky: boolean;
  /** New files larger than this many bytes are left out of snapshots. */
  maxFileBytes: number;
  /** Snapshots older than this many days are pruned automatically. */
  keepDays: number;
  /** At most this many snapshots are kept per project. */
  keepCount: number;
}

export const CONFIG_KEYS = ["blockRisky", "maxFileBytes", "keepDays", "keepCount"] as const;

export const DEFAULT_CONFIG: Config = {
  blockRisky: false,
  maxFileBytes: 50 * 1024 * 1024,
  keepDays: 30,
  keepCount: 2000,
};

export function configPath(): string {
  return join(unwreckHome(), "config.json");
}

function readRaw(): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(configPath(), "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function positive(v: unknown, def: number): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : def;
}

export function readConfig(): Config {
  const raw = readRaw();
  return {
    blockRisky: typeof raw.blockRisky === "boolean" ? raw.blockRisky : DEFAULT_CONFIG.blockRisky,
    maxFileBytes: positive(raw.maxFileBytes, DEFAULT_CONFIG.maxFileBytes),
    keepDays: positive(raw.keepDays, DEFAULT_CONFIG.keepDays),
    keepCount: positive(raw.keepCount, DEFAULT_CONFIG.keepCount),
  };
}

/** Validate and save one setting. Throws a readable error for bad input. */
export function writeConfigValue(key: string, value: string): void {
  if (!(CONFIG_KEYS as readonly string[]).includes(key)) {
    throw new Error(`Unknown setting ${key}. Settings: ${CONFIG_KEYS.join(", ")}`);
  }
  let parsed: boolean | number;
  if (key === "blockRisky") {
    if (!["true", "false", "on", "off"].includes(value))
      throw new Error("blockRisky is true or false");
    parsed = value === "true" || value === "on";
  } else {
    const m = value.trim().match(/^(\d+(?:\.\d+)?)\s*(kb|mb|gb)?$/i);
    if (!m?.[1]) throw new Error(`${key} needs a positive number`);
    const mult =
      { kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 }[(m[2] ?? "").toLowerCase() as "kb"] ?? 1;
    parsed = Math.round(Number.parseFloat(m[1]) * mult);
    if (parsed <= 0) throw new Error(`${key} needs a positive number`);
  }
  const raw = readRaw();
  raw[key] = parsed;
  const file = configPath();
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`);
  renameSync(tmp, file);
}
