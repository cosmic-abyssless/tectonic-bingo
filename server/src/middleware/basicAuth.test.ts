import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "net";
import type { Server } from "http";
import bcrypt from "bcryptjs";
import { basicAuthFromEnv, basicAuthMiddleware } from "./basicAuth";

// Made by OpenTofu's bcrypt("correct horse"), the way infra/app-env.tf makes staging's: the server must accept that format.
const TOFU_HASH = "$2a$10$jwuv3IZ//D5R2Lb5Vch3g.PLn7bOtCQCCNOGLVqx923VBr7BvtkRG";

let server: Server;
let base: string;
const compare = vi.spyOn(bcrypt, "compare");

beforeAll(() => {
  const app = express();
  app.use(basicAuthMiddleware({ user: "team", hash: TOFU_HASH }));
  app.use((_req, res) => {
    res.json({ ok: true });
  });
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

const basic = (pair: string) => ({ authorization: `Basic ${Buffer.from(pair).toString("base64")}` });

describe("the staging password (BASIC_AUTH)", () => {
  it("asks for it, with a WWW-Authenticate challenge, when none is sent", async () => {
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(/^Basic realm="[^"]+"/);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("lets the right user and password through, on pages and the API alike", async () => {
    expect((await fetch(`${base}/`, { headers: basic("team:correct horse") })).status).toBe(200);
    expect((await fetch(`${base}/api/me`, { method: "POST", headers: basic("team:correct horse") })).status).toBe(200);
  });

  it("refuses a wrong password, a wrong user, and a header that isn't Basic", async () => {
    expect((await fetch(`${base}/`, { headers: basic("team:wrong horse") })).status).toBe(401);
    expect((await fetch(`${base}/`, { headers: basic("admin:correct horse") })).status).toBe(401);
    expect((await fetch(`${base}/`, { headers: basic("team") })).status).toBe(401);
    expect((await fetch(`${base}/`, { headers: { authorization: "Bearer abc" } })).status).toBe(401);
  });

  it("leaves the health checks open, so the platform can see the app is up", async () => {
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect((await fetch(`${base}/api/health`)).status).toBe(200);
    expect((await fetch(`${base}/healthz`)).status).toBe(401);
  });

  it("runs bcrypt once for the right password, not on every request", async () => {
    await fetch(`${base}/`, { headers: basic("team:correct horse") });
    compare.mockClear();
    for (let i = 0; i < 3; i++) expect((await fetch(`${base}/x${i}`, { headers: basic("team:correct horse") })).status).toBe(200);
    expect(compare).not.toHaveBeenCalled();
  });

  // Chrome drops the password on any 401, the app's own "not logged in" included, and then asked for it again on every
  // later request. The cookie a right answer sets carries the browser past that.
  it("remembers a browser that gave the right password with a cookie, accepted without the header", async () => {
    const res = await fetch(`${base}/`, { headers: basic("team:correct horse") });
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/^staging_pass=[0-9a-f]{64}; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax/);
    const cookie = setCookie.split(";")[0];
    expect((await fetch(`${base}/assets/chunk.js`, { headers: { cookie } })).status).toBe(200);
    expect((await fetch(`${base}/api/me`, { headers: { cookie: `other=1; ${cookie}` } })).status).toBe(200);
  });

  it("sets no cookie for a wrong password, and refuses a made-up or another password's cookie", async () => {
    expect((await fetch(`${base}/`, { headers: basic("team:wrong horse") })).headers.get("set-cookie")).toBeNull();
    expect((await fetch(`${base}/`, { headers: { cookie: `staging_pass=${"0".repeat(64)}` } })).status).toBe(401);
    expect((await fetch(`${base}/`, { headers: { cookie: "staging_pass=nothex" } })).status).toBe(401);

    const other = express();
    other.use(basicAuthMiddleware({ user: "team", hash: bcrypt.hashSync("another password", 4) }));
    other.use((_req, res) => res.json({ ok: true }));
    const otherServer = other.listen(0);
    try {
      const otherBase = `http://127.0.0.1:${(otherServer.address() as AddressInfo).port}`;
      const otherCookie = ((await fetch(otherBase, { headers: basic("team:another password") })).headers.get("set-cookie") ?? "").split(";")[0];
      expect(otherCookie).toMatch(/^staging_pass=/);
      expect((await fetch(`${base}/`, { headers: { cookie: otherCookie } })).status).toBe(401);
    } finally {
      otherServer.close();
    }
  });
});

describe("reading BASIC_AUTH", () => {
  it("is off when unset or blank", () => {
    expect(basicAuthFromEnv({})).toBeNull();
    expect(basicAuthFromEnv({ BASIC_AUTH: "  " })).toBeNull();
  });

  it("takes user:<bcrypt hash>, splitting at the first colon", () => {
    expect(basicAuthFromEnv({ BASIC_AUTH: `team:${TOFU_HASH}` })).toEqual({ user: "team", hash: TOFU_HASH });
    const b = bcrypt.hashSync("x", 4);
    expect(basicAuthFromEnv({ BASIC_AUTH: `team:${b}` })?.hash).toBe(b);
  });

  it("refuses a value that is set but isn't a user and a bcrypt hash, rather than leaving the site open", () => {
    expect(() => basicAuthFromEnv({ BASIC_AUTH: "team:plaintext" })).toThrow(/BASIC_AUTH/);
    expect(() => basicAuthFromEnv({ BASIC_AUTH: `team ${TOFU_HASH}` })).toThrow(/BASIC_AUTH/); // Caddy's file format
    expect(() => basicAuthFromEnv({ BASIC_AUTH: `:${TOFU_HASH}` })).toThrow(/BASIC_AUTH/);
  });
});
