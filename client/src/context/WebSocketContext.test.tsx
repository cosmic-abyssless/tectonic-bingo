// @vitest-environment jsdom
// While the site is dormant no page holds a live-update socket: an open one keeps the machine from stopping.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { SITE_DORMANT_SOCKET_CLOSE } from "@bingo/shared";
import { AuthProvider } from "./AuthContext";
import { WebSocketProvider } from "./WebSocketContext";

/** A stand-in for the browser's WebSocket that records each one opened. */
class FakeSocket {
  static OPEN = 1;
  static opened: FakeSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.opened.push(this);
  }
  send() {}
  close() {}
  /** The server closes it. */
  serverClose(code: number) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete window.__APP_CONFIG__;
  localStorage.clear();
  FakeSocket.opened = [];
});

/** /api/me answers as a clan member, with siteDormant from `dormant()` at the time it's asked. */
function me(dormant: () => boolean) {
  const fetchMock = vi.fn(async () =>
    new Response(JSON.stringify({ user: { id: "u1", inGuild: true, isAdmin: false }, devMode: false, isOwner: false, devAdminOff: false, siteDormant: dormant() }), { status: 200 }),
  );
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebSocket", FakeSocket);
  return fetchMock;
}

function renderProvider() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <AuthProvider>
          <WebSocketProvider>
            <div />
          </WebSocketProvider>
        </AuthProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("WebSocketProvider while dormant", () => {
  it("opens a socket for a logged-in clan member when the site is awake", async () => {
    window.__APP_CONFIG__ = { siteDormant: false };
    me(() => false);
    renderProvider();
    await vi.waitFor(() => expect(FakeSocket.opened).toHaveLength(1));
  });

  it("opens none while the site is dormant", async () => {
    window.__APP_CONFIG__ = { siteDormant: true };
    const fetchMock = me(() => true);
    renderProvider();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await act(async () => {});
    expect(FakeSocket.opened).toHaveLength(0);
  });

  it("doesn't reconnect once a server that went dormant turns it away, and asks /api/me again", async () => {
    window.__APP_CONFIG__ = { siteDormant: false };
    let dormant = false;
    const fetchMock = me(() => dormant);
    renderProvider();
    await vi.waitFor(() => expect(FakeSocket.opened).toHaveLength(1));
    const asked = fetchMock.mock.calls.length;

    vi.useFakeTimers();
    dormant = true;
    act(() => FakeSocket.opened[0]!.serverClose(SITE_DORMANT_SOCKET_CLOSE));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(fetchMock.mock.calls.length).toBe(asked + 1);
    expect(FakeSocket.opened).toHaveLength(1);
  });

  it("does reconnect after any other close", async () => {
    window.__APP_CONFIG__ = { siteDormant: false };
    me(() => false);
    renderProvider();
    await vi.waitFor(() => expect(FakeSocket.opened).toHaveLength(1));

    vi.useFakeTimers();
    act(() => FakeSocket.opened[0]!.serverClose(1006));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(FakeSocket.opened).toHaveLength(2);
  });
});
