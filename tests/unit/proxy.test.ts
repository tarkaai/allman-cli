import { describe, expect, it } from "vitest";
import {
  describeProxy,
  parseProxySpec,
  proxyFailure,
  proxyUrl,
  toPlaywrightProxy,
} from "@/linkedin/api/proxy.js";

describe("parseProxySpec", () => {
  it("parses host:port", () => {
    expect(parseProxySpec("proxy.example:8080")).toEqual({ host: "proxy.example", port: 8080 });
  });

  it("parses host:port:user:pass", () => {
    expect(parseProxySpec("proxy.example:8080:alice:s3cret")).toEqual({
      host: "proxy.example",
      port: 8080,
      username: "alice",
      password: "s3cret",
    });
  });

  it("keeps colons inside the password", () => {
    expect(parseProxySpec("proxy.example:8080:alice:a:b:c").password).toBe("a:b:c");
  });

  it("parses a proxy URL with encoded credentials", () => {
    expect(parseProxySpec("http://alice:p%40ss%3Aw@proxy.example:3128")).toEqual({
      host: "proxy.example",
      port: 3128,
      username: "alice",
      password: "p@ss:w",
    });
  });

  it("accepts an explicit default port, which URL parsing would otherwise drop", () => {
    expect(parseProxySpec("http://proxy.example:80")).toEqual({ host: "proxy.example", port: 80 });
    expect(parseProxySpec("http://alice:pw@proxy.example:80/")).toMatchObject({ port: 80 });
  });

  it("rejects malformed percent-encoding and paths with a clear message", () => {
    expect(() => parseProxySpec("http://u:p%zz@proxy.example:8080")).toThrow(/percent-encoding/);
    expect(() => parseProxySpec("http://proxy.example:8080/some/path")).toThrow(/path or query/);
    expect(() => parseProxySpec("http://proxy.example:8080?x=1")).toThrow(/path or query/);
  });

  it("parses bracketed IPv6 hosts", () => {
    expect(parseProxySpec("[::1]:8080")).toEqual({ host: "::1", port: 8080 });
    expect(parseProxySpec("http://[::1]:8080")).toEqual({ host: "::1", port: 8080 });
  });

  it.each([
    ["", /empty/],
    ["proxy.example", /Invalid proxy/],
    ["proxy.example:abc", /port/],
    ["proxy.example:0", /port/],
    ["proxy.example:70000", /port/],
    ["proxy.example:8080:alice", /username and password/],
    ["socks5://proxy.example:1080", /only HTTP/],
    ["https://proxy.example:443", /only HTTP/],
    ["http://proxy.example", /missing port/],
  ])("rejects %j", (spec, message) => {
    expect(() => parseProxySpec(spec)).toThrow(message);
  });

  it("never echoes credentials in an error", () => {
    expect(() => parseProxySpec("http://alice:hunter2@proxy.example")).toThrow(/missing port/);
    try {
      parseProxySpec("ftp://alice:hunter2@proxy.example:21");
    } catch (err) {
      expect(String(err)).not.toContain("hunter2");
    }
  });
});

describe("proxy formatting", () => {
  const proxy = { host: "proxy.example", port: 8080, username: "alice", password: "p@ss:w/1" };

  it("describeProxy omits credentials", () => {
    expect(describeProxy(proxy)).toBe("proxy.example:8080");
    expect(describeProxy({ host: "::1", port: 8080 })).toBe("[::1]:8080");
  });

  it("proxyUrl percent-encodes credentials so they round-trip", () => {
    const url = new URL(proxyUrl(proxy));
    expect(decodeURIComponent(url.username)).toBe("alice");
    expect(decodeURIComponent(url.password)).toBe("p@ss:w/1");
    expect(url.host).toBe("proxy.example:8080");
  });

  it("toPlaywrightProxy maps to Playwright's launch option", () => {
    expect(toPlaywrightProxy(proxy)).toEqual({
      server: "http://proxy.example:8080",
      username: "alice",
      password: "p@ss:w/1",
    });
    expect(toPlaywrightProxy({ host: "proxy.example", port: 8080 })).toEqual({
      server: "http://proxy.example:8080",
    });
    expect(toPlaywrightProxy(undefined)).toBeUndefined();
  });

  it("proxyFailure names the proxy, not its credentials", () => {
    const message = proxyFailure(proxy, {
      code: "ECONNREFUSED",
      message: "connect refused",
    }).message;
    expect(message).toContain("proxy.example:8080");
    expect(message).toContain("Not retried over a direct connection");
    expect(message).not.toContain("p@ss");
  });
});
