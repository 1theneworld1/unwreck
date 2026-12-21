import { readFileSync } from "node:fs";
import { join } from "node:path";
import { unwreckHome } from "./paths.js";

export interface Config {
  /** Deny (instead of only flagging) commands that change things unwreck can't restore. */
  blockRisky: boolean;
  /** New files larger than this many bytes are left out of snapshots. */
  maxFileBytes: number;
}

export const DEFAULT_CONFIG: Config = {
  blockRisky: false,
  maxFileBytes: 50 * 1024 * 1024,
};

export function configPath(): string {
  return join(unwreckHome(), "config.json");
}

export function readConfig(): Config {
  try {
    const parsed = JSON.parse(readFileSync(configPath(), "utf8")) as Partial<Config>;
    return {
      blockRisky:
        typeof parsed.blockRisky === "boolean" ? parsed.blockRisky : DEFAULT_CONFIG.blockRisky,
      maxFileBytes:
        typeof parsed.maxFileBytes === "number" && parsed.maxFileBytes > 0
          ? parsed.maxFileBytes
          : DEFAULT_CONFIG.maxFileBytes,
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}
