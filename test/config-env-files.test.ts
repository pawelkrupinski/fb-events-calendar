import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * These guard two mistakes that are silent but costly: a secret file that isn't
 * ignored (leaks on the next `git add -A`) and a secret file that isn't loaded
 * (alerting configured but dead). Both had actually happened.
 */
describe("env file handling", () => {
  const gitignore = readFileSync(join(ROOT, ".gitignore"), "utf8");
  const config = readFileSync(join(ROOT, "src/config.ts"), "utf8");

  it("gitignores every local env file", () => {
    const ignored = gitignore.split("\n").map((l) => l.trim());
    expect(ignored).toContain(".env");
    expect(ignored).toContain(".env.local");
    expect(ignored).toContain(".env.*.local");
  });

  it("loads .env.local as well as .env", () => {
    expect(config).toMatch(/dotenv\.config\(\{[^}]*\.env\.local/);
    expect(config).toMatch(/dotenv\.config\(\{[^}]*"\.env"/);
  });

  it("loads .env.local BEFORE .env, which is what gives it precedence", () => {
    // dotenv never overwrites an already-set variable, so load order IS the
    // precedence rule. Swapping these two lines would silently make .env win.
    const local = config.indexOf(".env.local");
    const base = config.indexOf('resolve(ROOT, ".env")');
    expect(local).toBeGreaterThan(-1);
    expect(base).toBeGreaterThan(-1);
    expect(local).toBeLessThan(base);
  });

  it("resolves env files against the repo root, not the cwd", () => {
    // A cwd-relative path silently loads nothing when the CLI is run from
    // elsewhere — the config just falls back to defaults.
    expect(config).toMatch(/dotenv\.config\(\{\s*path:\s*resolve\(ROOT,/);
  });
});
