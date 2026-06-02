import { describe, it, expect } from "vitest";
import { extractCity, cityKey } from "../src/city.js";

describe("extractCity", () => {
  it("pulls the city out of a full Polish address", () => {
    expect(extractCity("ulica Szewska 20, 61-760 Poznań, Polska")).toBe("Poznań");
  });
  it("handles a German address with a 5-digit postal code", () => {
    expect(extractCity("Lindenstraße 10C, 19089 Barnin, Deutschland")).toBe(
      "Barnin",
    );
  });
  it("drops a trailing country with no postal code", () => {
    expect(extractCity("Koh Phangan, Thailand")).toBe("Koh Phangan");
    expect(extractCity("Poznan, Poland")).toBe("Poznan");
  });
  it("returns a bare city unchanged", () => {
    expect(extractCity("Poznań")).toBe("Poznań");
  });
  it("returns null for online/empty locations", () => {
    expect(extractCity("Online event")).toBeNull();
    expect(extractCity("")).toBeNull();
    expect(extractCity(null)).toBeNull();
  });
});

describe("cityKey", () => {
  it("folds diacritics and case so spelling variants merge", () => {
    expect(cityKey("Poznań")).toBe(cityKey("Poznan"));
    expect(cityKey("POZNAŃ")).toBe(cityKey("poznań"));
    expect(cityKey("Wrocław")).toBe(cityKey("Wroclaw"));
  });
});
