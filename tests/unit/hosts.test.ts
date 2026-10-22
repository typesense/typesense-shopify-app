import { describe, expect, it } from "vitest";
import { isCloudHost, isLoopbackHost, isPrivateHost } from "@server/domain/connection";

describe("hosts", () => {
  it("classifies hosts", () => {
    expect(isCloudHost("abc123.a1.typesense.net")).toBe(true);
    expect(isCloudHost("abc123-1.a1.typesense.net")).toBe(true);
    expect(isCloudHost("search.example.com")).toBe(false);
    expect(isPrivateHost("localhost")).toBe(true);
    expect(isPrivateHost("10.0.0.5")).toBe(true);
    expect(isPrivateHost("192.168.1.9")).toBe(true);
    expect(isPrivateHost("host.docker.internal")).toBe(true);
    expect(isPrivateHost("search.example.com")).toBe(false);
  });

  it("checks addresses against the private ranges", () => {
    for (const host of [
      "127.0.0.1",
      "172.16.0.1",
      "172.31.255.255",
      "169.254.1.1",
      "100.64.0.1",
      "::1",
      "[::1]",
      "fd12::1",
      "fe80::1",
    ]) {
      expect(isPrivateHost(host)).toBe(true);
    }
    for (const host of ["172.32.0.1", "8.8.8.8", "2001:db8::1", "127.999.1.1"]) {
      expect(isPrivateHost(host)).toBe(false);
    }
    for (const host of ["127.1", "2130706433", "0x7f.1", "10.1"]) {
      expect(isPrivateHost(host)).toBe(true);
    }
    expect(isPrivateHost("printer.local")).toBe(true);
    expect(isPrivateHost("LOCALHOST")).toBe(true);
    expect(isCloudHost("ABC.a1.Typesense.NET")).toBe(true);
    expect(isCloudHost("typesense.net.example.com")).toBe(false);
  });

  it("tells loopback hosts from other private ones", () => {
    for (const host of [
      "localhost",
      "LOCALHOST",
      "search.localhost",
      "127.0.0.1",
      "127.8.9.10",
      "127.1",
      "2130706433",
      "::1",
      "[::1]",
    ]) {
      expect(isLoopbackHost(host)).toBe(true);
    }
    for (const host of [
      "10.0.0.5",
      "128.0.0.1",
      "192.168.1.9",
      "host.docker.internal",
      "printer.local",
      "fd12::1",
      "localhost.example.com",
    ]) {
      expect(isLoopbackHost(host)).toBe(false);
    }
  });
});
