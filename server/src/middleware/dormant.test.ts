import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express from "express";
import type { AddressInfo } from "net";
import type { Server } from "http";
import type { SessionUser } from "../types";
import { SITE_DORMANT_MESSAGE, siteDormant } from "../dormant";
import { dormantMiddleware } from "./dormant";

let server: Server;
let base: string;

beforeAll(() => {
  const app = express();
  app.use((req, _res, next) => {
    // Stands in for passport: a Player ("player"), a Site Admin ("admin"), or nobody.
    const who = req.header("x-user");
    if (who) (req as unknown as { user: SessionUser }).user = { id: who, isAdmin: who === "admin" } as SessionUser;
    next();
  });
  app.use(dormantMiddleware());
  app.use((_req, res) => {
    res.json({ ok: true });
  });
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

async function status(method: string, path: string, who: string | null = "player"): Promise<number> {
  return (await fetch(`${base}${path}`, { method, headers: who ? { "x-user": who } : {} })).status;
}

describe("dormant mode's write guard", () => {
  it("refuses a Player's API write with a 423 and the app's usual { error, code }", async () => {
    const res = await fetch(`${base}/api/bingos/b1/submissions`, { method: "POST", headers: { "x-user": "player" } });
    expect(res.status).toBe(423);
    expect(await res.json()).toEqual({ error: SITE_DORMANT_MESSAGE, code: "site_dormant" });
  });

  it("refuses every write method, and anonymous writes too", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect(await status(method, "/api/bingos/b1/admin/teams/t1")).toBe(423);
    expect(await status("POST", "/api/bingos/b1/signup", null)).toBe(423);
  });

  it("lets reads through", async () => {
    for (const method of ["GET", "HEAD", "OPTIONS"]) expect(await status(method, "/api/bingos/b1/board")).toBe(200);
  });

  it("lets a Site Admin write anything", async () => {
    expect(await status("POST", "/api/bingos/b1/submissions", "admin")).toBe(200);
    expect(await status("PATCH", "/api/bingos/b1/admin/settings", "admin")).toBe(200);
    expect(await status("DELETE", "/api/admin/bingos/b1", "admin")).toBe(200);
  });

  it("leaves everything outside /api alone: logins, the MCP server, image variants and icons", async () => {
    for (const path of ["/auth/logout", "/auth/phone-link", "/mcp", "/token", "/register", "/uploads/x.png", "/wiki-icons/Coins.png"]) {
      expect(await status("POST", path)).toBe(200);
    }
  });

  // Each exemption passes for a Player; a write next to it is refused.
  const exempt: [method: string, path: string, neighbour: [method: string, path: string]][] = [
    ["POST", "/api/client-errors", ["POST", "/api/clients-errors"]],
    ["POST", "/api/bug-reports", ["DELETE", "/api/bug-reports"]],
    ["POST", "/api/bingos/b1/presence", ["PUT", "/api/bingos/b1/presence"]],
    ["POST", "/api/bingos/b1/catch-up/dismiss", ["POST", "/api/bingos/b1/catch-up"]],
    ["POST", "/api/bingos/b1/achievements/opened", ["POST", "/api/bingos/b1/achievements/opened/extra"]],
    ["POST", "/api/bingos/b1/achievements/popups-shown", ["POST", "/api/bingos/b1/achievements"]],
    ["POST", "/api/me/tutorial-seen", ["POST", "/api/me/tutorial-seen-again"]],
    ["PUT", "/api/me/settings", ["PATCH", "/api/me/settings"]],
    ["PUT", "/api/me/notifications/settings", ["PUT", "/api/me/notificationsettings"]],
    ["POST", "/api/me/notifications/read", ["POST", "/api/bingos/b1/notifications/read"]],
    ["POST", "/api/me/notifications/offers/answer", ["POST", "/api/me/offers/answer"]],
    ["DELETE", "/api/me/notifications", ["DELETE", "/api/me"]],
    ["DELETE", "/api/me/mcp-connections/c1", ["DELETE", "/api/me/mcp-connections"]],
  ];
  for (const [method, path, [nMethod, nPath]] of exempt) {
    it(`lets a Player ${method} ${path}, but not ${nMethod} ${nPath}`, async () => {
      expect(await status(method, path)).toBe(200);
      expect(await status(nMethod, nPath)).toBe(423);
    });
  }

  it("matches a Bingo's page-state writes for that Bingo only, not one nested deeper", async () => {
    expect(await status("POST", "/api/bingos/b1/mod/presence")).toBe(423);
    expect(await status("POST", "/api/bingos/b1/admin/catch-up/dismiss")).toBe(423);
  });

  it("ignores the query string, and can't be dodged by the path's case (Express routes ignore it)", async () => {
    expect(await status("POST", "/api/bingos/b1/presence?x=1")).toBe(200);
    expect(await status("POST", "/API/bingos/b1/submissions")).toBe(423);
    expect(await status("POST", "/Api/Bingos/b1/presence")).toBe(200);
  });
});

describe("siteDormant", () => {
  it("is on only for SITE_DORMANT=true", () => {
    expect(siteDormant({ SITE_DORMANT: "true" })).toBe(true);
    for (const value of [undefined, "", "false", "1", "TRUE"]) expect(siteDormant({ SITE_DORMANT: value })).toBe(false);
  });
});
