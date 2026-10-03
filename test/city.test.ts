import { describe, it, expect } from "vitest";
import { extractCity, cityKey, filterCity } from "../src/city.js";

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

describe("filterCity", () => {
  it("files coordinates within 20 km of Poznań under Poznań", () => {
    expect(filterCity("Jezioro Strzeszyńskie", 52.4596, 16.8305)).toBe("Poznań");
    expect(filterCity(null, 52.4106, 17.0789)).toBe("Poznań");
  });
  it("keeps the parsed city outside the radius or without coordinates", () => {
    expect(filterCity("Gniezno", 52.535, 17.5826)).toBe("Gniezno");
    expect(filterCity("Jezioro Strzeszyńskie", null, null)).toBe("Jezioro Strzeszyńskie");
  });
});
