// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { AuthProvider } from "../../context/AuthContext";
import { DormantBanner } from "./DormantBanner";

const TEXT = "The site is resting between bingos: everything is read-only until the next one";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.__APP_CONFIG__;
  localStorage.clear();
});

/** /api/me answers as this viewer (null: logged out, a 401), with this siteDormant (undefined: left out). */
function me(user: { isAdmin: boolean } | null, siteDormant?: boolean) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      user
        ? new Response(JSON.stringify({ user: { id: "u1", ...user }, devMode: false, isOwner: false, devAdminOff: false, siteDormant }), { status: 200 })
        : new Response(JSON.stringify({ error: "Not logged in" }), { status: 401 }),
    ),
  );
}

function renderBanner() {
  return render(
    <AuthProvider>
      <DormantBanner />
    </AuthProvider>,
  );
}

describe("DormantBanner", () => {
  it("shows across the page while dormant, from the page's injected config before any answer (the login page)", async () => {
    window.__APP_CONFIG__ = { siteDormant: true };
    me(null);
    renderBanner();
    expect(screen.getByRole("status").textContent).toBe(`${TEXT}.`);
  });

  it("tells a Site Admin they can still make changes", async () => {
    window.__APP_CONFIG__ = { siteDormant: true };
    me({ isAdmin: true }, true);
    renderBanner();
    expect((await screen.findByText(/you can still make changes/)).textContent).toBe(`${TEXT} (you can still make changes).`);
  });

  it("learns it from /api/me where nothing is injected (the Vite dev server)", async () => {
    me({ isAdmin: false }, true);
    renderBanner();
    expect((await screen.findByRole("status")).textContent).toBe(`${TEXT}.`);
  });

  it("shows nothing when the site isn't dormant", async () => {
    window.__APP_CONFIG__ = { siteDormant: false };
    me({ isAdmin: false }, false);
    renderBanner();
    await vi.waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    expect(screen.queryByRole("status")).toBeNull();
  });
});
