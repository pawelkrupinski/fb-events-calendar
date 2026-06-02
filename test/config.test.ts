import { describe, it, expect, beforeEach, vi } from "vitest";

// config.ts parses process.env once at module-eval time, so each case resets the
// module registry and re-imports with the env it wants. dotenv.config() never
// overrides an already-set key, so assigning "" reliably simulates "unset".

describe("fbCookies", () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.FB_C_USER = "";
    process.env.FB_XS = "";
    process.env.FB_DATR = "";
    process.env.FB_SB = "";
    process.env.FB_FR = "";
  });

  it("returns undefined when the required c_user/xs pair is blank", async () => {
    const { fbCookies } = await import("../src/config.js");
    expect(fbCookies()).toBeUndefined();
  });

  it("returns just the required pair when optional cookies are unset", async () => {
    process.env.FB_C_USER = "100";
    process.env.FB_XS = "secret";
    const { fbCookies } = await import("../src/config.js");
    expect(fbCookies()).toEqual({ c_user: "100", xs: "secret" });
  });

  it("includes datr/sb/fr when present", async () => {
    process.env.FB_C_USER = "100";
    process.env.FB_XS = "secret";
    process.env.FB_DATR = "dd";
    process.env.FB_SB = "ss";
    process.env.FB_FR = "ff";
    const { fbCookies } = await import("../src/config.js");
    expect(fbCookies()).toEqual({
      c_user: "100",
      xs: "secret",
      datr: "dd",
      sb: "ss",
      fr: "ff",
    });
  });

  it("returns undefined when only c_user is set", async () => {
    process.env.FB_C_USER = "100";
    const { fbCookies } = await import("../src/config.js");
    expect(fbCookies()).toBeUndefined();
  });
});

describe("loadWatchlist", () => {
  it("parses watchlist.json into groups/organizers/labels with no placeholders", async () => {
    const { loadWatchlist } = await import("../src/config.js");
    const wl = loadWatchlist();
    expect(Array.isArray(wl.groups)).toBe(true);
    expect(Array.isArray(wl.organizers)).toBe(true);
    expect(typeof wl.labels).toBe("object");
    // The EXAMPLE_* template placeholders are filtered out.
    expect(
      [...wl.groups, ...wl.organizers].some((s) => /EXAMPLE_/.test(s)),
    ).toBe(false);
  });
});
