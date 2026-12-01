import { describe, expect, it } from "vitest";
import {
  conversationSlug,
  isLinkedInUrl,
  normalizeSlug,
  sanitizeSlug,
  slugFromLinkedInUrl,
  slugFromUrl,
  urlFromSlug,
} from "@/utils/slug.js";

describe("normalizeSlug", () => {
  it("lowercases, trims and NFC-normalizes", () => {
    expect(normalizeSlug("  Sarah-Chen ")).toBe("sarah-chen");
    // "é" as e + combining acute → the single composed code point
    expect(normalizeSlug("Jose\u0301-garcia")).toBe("jos\u00e9-garcia");
  });

  it("decodes percent-escapes to the same slug as the literal form", () => {
    expect(normalizeSlug("jos%C3%A9-garcia-123")).toBe("josé-garcia-123");
    expect(normalizeSlug("josé-garcia-123")).toBe("josé-garcia-123");
  });

  it("accepts non-Latin scripts, digits, hyphen and underscore", () => {
    expect(normalizeSlug("王小明-123")).toBe("王小明-123");
    expect(normalizeSlug("a_b-9")).toBe("a_b-9");
  });

  it("returns null instead of guessing", () => {
    for (const bad of [
      "",
      "   ",
      "ann.marie",
      "a/b",
      "..",
      "a b",
      "a\\b",
      "x?y",
      "x#y",
      "bad%ZZescape",
      "%2e%2e",
      "a%2Fb",
      "a\u0000b",
      "x".repeat(201),
    ]) {
      expect(normalizeSlug(bad), JSON.stringify(bad)).toBeNull();
    }
    expect(normalizeSlug(null)).toBeNull();
    expect(normalizeSlug(undefined)).toBeNull();
  });
});

describe("slugFromUrl", () => {
  it("extracts slug from a full LinkedIn URL", () => {
    expect(slugFromUrl("https://www.linkedin.com/in/sarah-chen/")).toBe("sarah-chen");
    expect(slugFromUrl("https://linkedin.com/in/john-doe")).toBe("john-doe");
    expect(slugFromUrl("http://www.linkedin.com/in/Jane-Smith/")).toBe("jane-smith");
  });

  it("passes through a plain slug unchanged", () => {
    expect(slugFromUrl("sarah-chen")).toBe("sarah-chen");
    expect(slugFromUrl("john123")).toBe("john123");
  });

  it("lowercases the result", () => {
    expect(slugFromUrl("Sarah-Chen")).toBe("sarah-chen");
  });

  it("takes the whole /in/ segment, whatever follows it", () => {
    expect(slugFromUrl("https://www.linkedin.com/in/sarah-chen?trk=x")).toBe("sarah-chen");
    expect(slugFromUrl("https://www.linkedin.com/in/sarah-chen#about")).toBe("sarah-chen");
    expect(slugFromUrl("https://www.linkedin.com/in/sarah-chen/details/experience/")).toBe(
      "sarah-chen"
    );
    expect(slugFromUrl("https://uk.linkedin.com/in/sarah-chen")).toBe("sarah-chen");
    expect(slugFromUrl("  linkedin.com/in/sarah-chen  ")).toBe("sarah-chen");
  });

  it("never truncates a non-ASCII or percent-encoded slug", () => {
    expect(slugFromUrl("https://www.linkedin.com/in/jos%C3%A9-garcia-123/")).toBe(
      "josé-garcia-123"
    );
    expect(slugFromUrl("https://www.linkedin.com/in/josé-garcia")).toBe("josé-garcia");
    expect(slugFromUrl("jos%C3%A9-garcia")).toBe("josé-garcia");
  });

  it("refuses a slug it cannot take whole, rather than a prefix of it", () => {
    // Each of these used to come back as a shorter, different slug.
    for (const bad of [
      "linkedin.com/in/ann.marie",
      "https://www.linkedin.com/in/bad%ZZ/",
      "https://www.linkedin.com/in/a%2Fb",
      "https://www.linkedin.com/in/",
      "https://www.linkedin.com/in/%2e%2e/",
    ]) {
      expect(() => slugFromUrl(bad), bad).toThrow("Could not extract");
    }
  });

  it("refuses a bare word that is not a slug", () => {
    expect(() => slugFromUrl("not a slug")).toThrow("Could not extract");
    expect(() => slugFromUrl("")).toThrow("Could not extract");
  });

  it("refuses a look-alike host", () => {
    expect(() => slugFromUrl("https://notlinkedin.com/in/sarah-chen")).toThrow();
    expect(() => slugFromUrl("https://evil.example/linkedin.com/in/sarah-chen")).toThrow();
  });

  it("throws for a non-LinkedIn URL", () => {
    expect(() => slugFromUrl("https://twitter.com/sarah")).toThrow(
      "Could not extract a LinkedIn profile slug"
    );
  });
});

describe("isLinkedInUrl", () => {
  it("returns true for LinkedIn URLs", () => {
    expect(isLinkedInUrl("https://www.linkedin.com/in/sarah-chen/")).toBe(true);
    expect(isLinkedInUrl("linkedin.com/in/john")).toBe(true);
  });

  it("returns false when the slug is malformed", () => {
    expect(isLinkedInUrl("linkedin.com/in/ann.marie")).toBe(false);
    expect(slugFromLinkedInUrl("linkedin.com/in/ann.marie")).toBeNull();
    expect(slugFromLinkedInUrl("linkedin.com/in/Jos%C3%A9")).toBe("josé");
    expect(slugFromLinkedInUrl("sarah-chen")).toBeNull();
  });

  it("returns false for non-LinkedIn strings", () => {
    expect(isLinkedInUrl("sarah-chen")).toBe(false);
    expect(isLinkedInUrl("https://twitter.com/sarah")).toBe(false);
  });
});

describe("urlFromSlug", () => {
  it("builds a full LinkedIn profile URL", () => {
    expect(urlFromSlug("sarah-chen")).toBe("https://www.linkedin.com/in/sarah-chen/");
  });
});

describe("sanitizeSlug", () => {
  it("lowercases and removes special chars", () => {
    expect(sanitizeSlug("Sarah Chen")).toBe("sarah-chen");
    expect(sanitizeSlug("John O'Brien")).toBe("john-obrien");
    expect(sanitizeSlug("  spaces  ")).toBe("spaces");
  });

  it("collapses multiple dashes", () => {
    expect(sanitizeSlug("a--b---c")).toBe("a-b-c");
  });

  it("trims leading/trailing dashes", () => {
    expect(sanitizeSlug("-test-")).toBe("test");
  });
});

describe("conversationSlug", () => {
  it("returns the slug for a 1:1 conversation", () => {
    expect(conversationSlug("Sarah Chen", false)).toBe("sarah-chen");
  });

  it("prefixes group conversations with group-", () => {
    expect(conversationSlug("Engineering Team", true)).toBe("group-engineering-team");
  });
});
