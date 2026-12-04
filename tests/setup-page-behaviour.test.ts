// Behaviour tests for Slice S of .spec-1126.md (setup page follow-ups #174, #178, #167).
//
// The page's browser code is not importable without a DOM, so these tests assume the following NEW named exports of
// web/setup/setup.js. Everything is driven with stub objects and vitest fake timers (no DOM library).
//
//   createPollController(): { start(poll): void; cancel(): void }
//     One controller per page. start() first cancels any poll it is already running (clears that poll's timer), then
//     begins polling every 2000 ms with the global setInterval/clearInterval (looked up at call time, so fake timers
//     work). poll = {
//       service: string,
//       nickname: string,
//       popup?: { closed: boolean; close(): void },   // undefined when the sign-in ran in this tab
//       fetchConnections(): Promise<Connection[]>,    // the page passes () => api("GET", "/api/connections")
//       onFound(found: Connection, connections: Connection[]): void,   // the normal success path
//       onStatus(message: string, kind: "error"): void,                // writes on the poll's card
//     }
//     Per tick: if popup.closed, fetch once more; found -> onFound, absent -> stop and
//     onStatus("The sign-in tab was closed before finishing. Press Connect to try again.", "error").
//     Otherwise fetch; found -> stop + onFound; absent -> keep going; rejects -> keep going (transient).
//     After 10 minutes unfound -> stop + onStatus("Still not connected after 10 minutes. Try Connect again.", "error").
//     Once cancelled (by start() of another poll, by cancel(), or by finishing) a poll never calls onFound or
//     onStatus, including when a fetch that was already in flight resolves afterwards.
//     A hook for the callback-page failure (popupError) may be added; it is not tested here.
//
//   describeConnected({ service, nickname, connections, existedBefore }):
//       { kind: "ok" | "warn"; text: string; undo: { revoke: boolean } | undefined }
//     Pure model of the status shown once the connection appeared (the Undo/Keep buttons are built from it).
//     `connections` is the fresh /api/connections list; `existedBefore` is true for a Reconnect.
//
//   undoConnection({ button, service, nickname, revoke, disconnect, showStatus }): Promise<void>
//     button: { disabled: boolean }. disconnect(service, nickname, { confirm: false, revoke }): Promise<boolean>
//     (the page's disconnect() gains a boolean result: true after it removed the connection and re-rendered, false
//     when it failed; the card is bound by the caller). showStatus(service, message, kind) writes on the CURRENT card
//     for that service (looked up after the re-render). Never rejects.
//       - sets button.disabled = true before awaiting disconnect;
//       - disconnect resolved true  -> showStatus(service, `Removed ${nickname}.`, "ok"), after disconnect resolved;
//       - disconnect resolved false or rejected -> button.disabled = false, showStatus is not called with "ok".
//
// Also changed in web/setup (checked statically, because there is no DOM to render into): S3, S4, S10.
// renderVersion (S9) keeps its current behaviour; its test is a characterisation test and passes today.

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as pageModule from "../web/setup/setup.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const page = pageModule as unknown as Record<string, any>;

const repo = resolve(import.meta.dirname, "..");
const html = readFileSync(join(repo, "web/setup/index.html"), "utf8");
const script = readFileSync(join(repo, "web/setup/setup.js"), "utf8");

type Profile = { accountId?: string; displayName?: string };
type Connection = { service: string; connectionName: string; configured: boolean; virtual: boolean; profile?: Profile };
const conn = (service: string, connectionName: string, accountId?: string, displayName?: string): Connection => ({
  service,
  connectionName,
  configured: true,
  virtual: false,
  profile: accountId === undefined && displayName === undefined ? undefined : { accountId, displayName },
});

const TICK = 2000;
const CLOSED_MESSAGE = "The sign-in tab was closed before finishing. Press Connect to try again.";

function deferred<T>() {
  let resolveIt!: (value: T) => void;
  let rejectIt!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolveIt = res;
    rejectIt = rej;
  });
  return { promise, resolve: resolveIt, reject: rejectIt };
}

// ---------------------------------------------------------------------------------------------------------------
// S1, S2: the poll controller

describe("poll controller (S1, S2)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** A poll whose server list is `list` (mutate it to make a connection appear). */
  function makePoll(overrides: Record<string, unknown> = {}, service = "gmail", nickname = "home") {
    const list: Connection[] = [];
    const popup = { closed: false, close: vi.fn() };
    const fetchConnections = vi.fn(async () => structuredClone(list));
    const onFound = vi.fn();
    const onStatus = vi.fn();
    const poll = { service, nickname, popup, fetchConnections, onFound, onStatus, ...overrides };
    return { poll, list, popup, fetchConnections, onFound, onStatus };
  }
  const tick = (ms = TICK) => vi.advanceTimersByTimeAsync(ms);

  it("polls every 2s, ignores an absent connection, and keeps going while the tab is open", async () => {
    const poller = page.createPollController();
    const a = makePoll();
    poller.start(a.poll);
    expect(vi.getTimerCount()).toBe(1);
    expect(a.fetchConnections).not.toHaveBeenCalled();
    await tick();
    expect(a.fetchConnections).toHaveBeenCalledTimes(1);
    await tick(TICK * 3);
    expect(a.fetchConnections).toHaveBeenCalledTimes(4);
    expect(a.onStatus).not.toHaveBeenCalled();
    expect(a.onFound).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
  });

  it("success path: calls onFound once with the found row and the list, then stops", async () => {
    const poller = page.createPollController();
    const a = makePoll();
    poller.start(a.poll);
    await tick();
    a.list.push(conn("gmail", "other", "o@example.com"), conn("gmail", "home", "h@example.com", "Home"));
    await tick();
    expect(a.onFound).toHaveBeenCalledTimes(1);
    expect(a.onFound.mock.calls[0][0]).toMatchObject({ connectionName: "home", profile: { displayName: "Home" } });
    expect(a.onFound.mock.calls[0][1]).toHaveLength(2);
    expect(a.onStatus).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await tick(TICK * 5);
    expect(a.fetchConnections).toHaveBeenCalledTimes(2);
  });

  it("a connection of another service or nickname does not count as found", async () => {
    const poller = page.createPollController();
    const a = makePoll();
    a.list.push(conn("notion", "home", "n1"), conn("gmail", "work", "w1"));
    poller.start(a.poll);
    await tick(TICK * 2);
    expect(a.onFound).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
  });

  it("survives a transient fetch failure and finds the connection on a later tick", async () => {
    const poller = page.createPollController();
    const a = makePoll();
    a.fetchConnections.mockRejectedValueOnce(new Error("network"));
    poller.start(a.poll);
    await tick();
    expect(a.onStatus).not.toHaveBeenCalled();
    a.list.push(conn("gmail", "home", "h1"));
    await tick();
    expect(a.onFound).toHaveBeenCalledTimes(1);
  });

  it("gives up after 10 minutes with the existing message", async () => {
    const poller = page.createPollController();
    const a = makePoll();
    poller.start(a.poll);
    await tick(9 * 60_000);
    expect(a.onStatus).not.toHaveBeenCalled();
    await tick(60_000 + 2 * TICK);
    expect(a.onStatus).toHaveBeenCalledTimes(1);
    expect(a.onStatus).toHaveBeenCalledWith("Still not connected after 10 minutes. Try Connect again.", "error");
    expect(vi.getTimerCount()).toBe(0);
  });

  describe("the user closes the sign-in tab early (S1)", () => {
    it("checks /api/connections once more; still absent: stops and shows the closed-tab error", async () => {
      const poller = page.createPollController();
      const a = makePoll();
      poller.start(a.poll);
      await tick();
      expect(a.fetchConnections).toHaveBeenCalledTimes(1);
      a.popup.closed = true;
      await tick();
      // the tick that noticed the closed tab fetches, then re-fetches once (R2)
      expect(a.fetchConnections).toHaveBeenCalledTimes(3);
      expect(a.onStatus).toHaveBeenCalledTimes(1);
      expect(a.onStatus).toHaveBeenCalledWith(CLOSED_MESSAGE, "error");
      expect(a.onFound).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      await tick(TICK * 5);
      expect(a.fetchConnections).toHaveBeenCalledTimes(3);
      expect(a.onStatus).toHaveBeenCalledTimes(1);
    });

    it("the connection appeared just before the tab closed: normal success, no error", async () => {
      const poller = page.createPollController();
      const a = makePoll();
      poller.start(a.poll);
      await tick();
      a.list.push(conn("gmail", "home", "h1", "Home"));
      a.popup.closed = true; // the callback page finished and the tab closed itself before our next poll
      await tick();
      expect(a.onFound).toHaveBeenCalledTimes(1);
      expect(a.onFound.mock.calls[0][0]).toMatchObject({ connectionName: "home" });
      expect(a.onStatus).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("also applies when the tab was already closed before the first tick", async () => {
      const poller = page.createPollController();
      const a = makePoll();
      a.popup.closed = true;
      poller.start(a.poll);
      await tick();
      expect(a.fetchConnections).toHaveBeenCalledTimes(2);
      expect(a.onStatus).toHaveBeenCalledWith(CLOSED_MESSAGE, "error");
    });

    it("a closed tab with a failed last check is not reported as a success", async () => {
      const poller = page.createPollController();
      const a = makePoll();
      a.popup.closed = true;
      a.fetchConnections.mockRejectedValue(new Error("network"));
      poller.start(a.poll);
      await tick(TICK * 2);
      expect(a.onFound).not.toHaveBeenCalled();
    });

    it("a poll with no popup (sign-in in this tab) never reports a closed tab", async () => {
      const poller = page.createPollController();
      const a = makePoll({ popup: undefined });
      poller.start(a.poll);
      await tick(TICK * 5);
      expect(a.onStatus).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);
      a.list.push(conn("gmail", "home", "h1"));
      await tick();
      expect(a.onFound).toHaveBeenCalledTimes(1);
    });
  });

  describe("only one poll is active at a time (S2)", () => {
    it("starting a second poll cancels the first one's timer before the new one starts", async () => {
      const poller = page.createPollController();
      const a = makePoll({}, "gmail", "home");
      const b = makePoll({}, "notion", "work");
      poller.start(a.poll);
      expect(vi.getTimerCount()).toBe(1);
      poller.start(b.poll);
      expect(vi.getTimerCount()).toBe(1);
      await tick(TICK * 3);
      expect(a.fetchConnections).not.toHaveBeenCalled();
      expect(b.fetchConnections).toHaveBeenCalledTimes(3);
    });

    it("clears the old timer before creating the new one", () => {
      const poller = page.createPollController();
      const events: string[] = [];
      const realSet = globalThis.setInterval;
      const realClear = globalThis.clearInterval;
      const setSpy = vi.spyOn(globalThis, "setInterval").mockImplementation(((...args: Parameters<typeof setInterval>) => {
        events.push("set");
        return realSet(...args);
      }) as typeof setInterval);
      const clearSpy = vi.spyOn(globalThis, "clearInterval").mockImplementation(((id: Parameters<typeof clearInterval>[0]) => {
        events.push("clear");
        return realClear(id);
      }) as typeof clearInterval);
      try {
        poller.start(makePoll().poll);
        poller.start(makePoll().poll);
      } finally {
        setSpy.mockRestore();
        clearSpy.mockRestore();
      }
      expect(events).toEqual(["set", "clear", "set"]);
    });

    it("the first poll can no longer find, time out or report a closed tab", async () => {
      const poller = page.createPollController();
      const a = makePoll({}, "gmail", "home");
      const b = makePoll({}, "slack", "ops");
      poller.start(a.poll);
      poller.start(b.poll);
      a.list.push(conn("gmail", "home", "h1"));
      a.popup.closed = true;
      await tick(11 * 60_000);
      expect(a.onFound).not.toHaveBeenCalled();
      expect(a.onStatus).not.toHaveBeenCalled();
      expect(a.fetchConnections).not.toHaveBeenCalled();
    });

    it("a cancelled poll never writes a status, even when its in-flight fetch resolves afterwards (found)", async () => {
      const poller = page.createPollController();
      const gate = deferred<Connection[]>();
      const a = makePoll({ fetchConnections: vi.fn(() => gate.promise) });
      const b = makePoll({}, "notion", "work");
      poller.start(a.poll);
      await tick(); // a's fetch is now pending
      expect(a.poll.fetchConnections).toHaveBeenCalledTimes(1);
      poller.start(b.poll);
      gate.resolve([conn("gmail", "home", "h1")]);
      await tick(0);
      expect(a.onFound).not.toHaveBeenCalled();
      expect(a.onStatus).not.toHaveBeenCalled();
    });

    it("a cancelled poll never writes a status when its in-flight last check after a closed tab resolves", async () => {
      const poller = page.createPollController();
      const gate = deferred<Connection[]>();
      const a = makePoll({ fetchConnections: vi.fn(() => gate.promise) });
      a.popup.closed = true;
      poller.start(a.poll);
      await tick();
      expect(a.poll.fetchConnections).toHaveBeenCalledTimes(1);
      poller.start(makePoll({}, "slack", "ops").poll);
      gate.resolve([]);
      await tick(0);
      expect(a.onStatus).not.toHaveBeenCalled();
      expect(a.onFound).not.toHaveBeenCalled();
    });

    it("cancel() stops the active poll and silences it", async () => {
      const poller = page.createPollController();
      const gate = deferred<Connection[]>();
      const a = makePoll({ fetchConnections: vi.fn(() => gate.promise) });
      poller.start(a.poll);
      await tick();
      poller.cancel();
      expect(vi.getTimerCount()).toBe(0);
      gate.resolve([conn("gmail", "home", "h1")]);
      await tick(TICK * 3);
      expect(a.onFound).not.toHaveBeenCalled();
      expect(a.onStatus).not.toHaveBeenCalled();
    });

    it("cancel() with nothing running is harmless, and the controller is reusable after a poll finished", async () => {
      const poller = page.createPollController();
      expect(() => poller.cancel()).not.toThrow();
      const a = makePoll();
      a.list.push(conn("gmail", "home", "h1"));
      poller.start(a.poll);
      await tick();
      expect(a.onFound).toHaveBeenCalledTimes(1);
      const b = makePoll({}, "slack", "ops");
      poller.start(b.poll);
      expect(vi.getTimerCount()).toBe(1);
      b.popup.closed = true;
      await tick();
      expect(b.onStatus).toHaveBeenCalledWith(CLOSED_MESSAGE, "error");
    });

    it("restarting the same card's poll leaves exactly one timer", async () => {
      const poller = page.createPollController();
      for (let i = 0; i < 5; i++) poller.start(makePoll().poll);
      expect(vi.getTimerCount()).toBe(1);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// S7, S8: the status model after a connection appeared

describe("describeConnected (S7, S8)", () => {
  const describeConnected = (input: Record<string, unknown>) => page.describeConnected({ existedBefore: false, ...input });

  it("a plain new connection is ok, with the display name when there is one, and has no Undo", () => {
    const connections = [conn("gmail", "home", "h@example.com", "Home")];
    expect(describeConnected({ service: "gmail", nickname: "home", connections })).toEqual({
      kind: "ok",
      text: "Connected home (Home).",
      undo: undefined,
    });
    const bare = [conn("gmail", "home", "h@example.com")];
    expect(describeConnected({ service: "gmail", nickname: "home", connections: bare })).toEqual({
      kind: "ok",
      text: "Connected home.",
      undo: undefined,
    });
  });

  it("a Reconnect (the nickname already existed) never gets Undo, even when it would look like a duplicate or lookalike", () => {
    const dup = [conn("gmail", "work", "same@example.com", "Sam"), conn("gmail", "home", "same@example.com", "Sam")];
    const result = describeConnected({ service: "gmail", nickname: "home", connections: dup, existedBefore: true });
    expect(result).toEqual({ kind: "ok", text: "Connected home (Sam).", undo: undefined });

    const look = [conn("gmail", "work", "bob@example.com", "bob@example.com"), conn("gmail", "bob", "x@example.com", "x@example.com")];
    const again = describeConnected({ service: "gmail", nickname: "bob", connections: look, existedBefore: true });
    expect(again.kind).toBe("ok");
    expect(again.undo).toBeUndefined();
  });

  it("a duplicate account warns, offers Undo, and Undo skips the provider revoke (revoke: false)", () => {
    const connections = [conn("gmail", "work", "sam@example.com", "Sam F."), conn("gmail", "second", "sam@example.com", "Sam F.")];
    expect(describeConnected({ service: "gmail", nickname: "second", connections })).toEqual({
      kind: "warn",
      text: "second is the same Gmail account as work (Sam F.). Undo removes second so you can connect a different account.",
      undo: { revoke: false },
    });
  });

  it("a duplicate Notion user gets the Notion wording and the same Undo", () => {
    const connections = [conn("notion", "work", "user-1", "Sam"), conn("notion", "home", "user-1", "Sam")];
    expect(describeConnected({ service: "notion", nickname: "home", connections })).toEqual({
      kind: "warn",
      text: "home signed in as the same Notion user as work. If you meant to connect a different workspace, that's fine: press Keep. If not, Undo removes home.",
      undo: { revoke: false },
    });
  });

  describe("a Notion duplicate by workspace (#177)", () => {
    const wconn = (nickname: string, accountId: string, workspaceId?: string): Connection =>
      ({
        service: "notion",
        connectionName: nickname,
        configured: true,
        virtual: false,
        profile: { accountId, displayName: "Sam", ...(workspaceId === undefined ? {} : { workspaceId }) },
      }) as unknown as Connection;

    it("uses the workspace wording when both connections have a workspaceId, even for different users", () => {
      const connections = [wconn("work", "user-1", "ws-A"), wconn("home", "user-2", "ws-A")];
      expect(describeConnected({ service: "notion", nickname: "home", connections })).toEqual({
        kind: "warn",
        text: "home reaches the same Notion workspace as work. If each sign-in shared different pages, that's fine: press Keep. If not, Undo removes home.",
        undo: { revoke: false },
      });
    });

    it("does not warn for one user on two workspaces", () => {
      const connections = [wconn("work", "user-1", "ws-A"), wconn("home", "user-1", "ws-B")];
      expect(describeConnected({ service: "notion", nickname: "home", connections })).toEqual({
        kind: "ok",
        text: "Connected home (Sam).",
        undo: undefined,
      });
    });

    it("keeps the old same-user wording when neither connection has a workspaceId", () => {
      const connections = [wconn("work", "user-1"), wconn("home", "user-1")];
      expect(describeConnected({ service: "notion", nickname: "home", connections })).toEqual({
        kind: "warn",
        text: "home signed in as the same Notion user as work. If you meant to connect a different workspace, that's fine: press Keep. If not, Undo removes home.",
        undo: { revoke: false },
      });
    });

    it("keeps the old wording when only one of the two has a workspaceId (they would not match, so no warning)", () => {
      const connections = [wconn("work", "user-1", "ws-A"), wconn("home", "user-1")];
      const result = describeConnected({ service: "notion", nickname: "home", connections });
      expect(result.kind).not.toBe("warn");
      expect(result.text).not.toContain("same Notion workspace");
    });

    it("uses the old wording when the workspaceIds are empty strings (identity falls back to accountId)", () => {
      const connections = [wconn("work", "user-1", ""), wconn("home", "user-1", "")];
      expect(describeConnected({ service: "notion", nickname: "home", connections }).text).toBe(
        "home signed in as the same Notion user as work. If you meant to connect a different workspace, that's fine: press Keep. If not, Undo removes home.",
      );
    });

    it("leaves other providers' duplicate wording unchanged even when a workspaceId is stored", () => {
      const connections = [
        { ...conn("slack", "work", "U1", "Acme"), profile: { accountId: "U1", displayName: "Acme", workspaceId: "T1" } },
        { ...conn("slack", "second", "U2", "Acme"), profile: { accountId: "U2", displayName: "Acme", workspaceId: "T1" } },
      ] as unknown as Connection[];
      const result = describeConnected({ service: "slack", nickname: "second", connections });
      expect(result.kind).toBe("warn");
      expect(result.text).not.toContain("Notion");
    });
  });

  it("a lookalike nickname warns with the new wording, and Undo revokes (revoke: true)", () => {
    const connections = [conn("gmail", "work", "bob@example.com", "bob@example.com"), conn("gmail", "bob", "x@example.com", "x@example.com")];
    expect(describeConnected({ service: "gmail", nickname: "bob", connections })).toEqual({
      kind: "warn",
      text: "Connected bob as x@example.com. That name matches the account on work. Right?",
      undo: { revoke: true },
    });
  });

  it("a lookalike with no display name says an unnamed account", () => {
    const connections = [conn("gmail", "work", "bob@example.com", "bob@example.com"), conn("gmail", "bob", "g-456")];
    expect(describeConnected({ service: "gmail", nickname: "bob", connections }).text).toBe(
      "Connected bob as an unnamed account. That name matches the account on work. Right?",
    );
  });

  it("works for other services (Slack lookalike by display name)", () => {
    const connections = [conn("slack", "ops", "U1", "acme"), conn("slack", "acme", "U2", "other-team")];
    expect(describeConnected({ service: "slack", nickname: "acme", connections })).toEqual({
      kind: "warn",
      text: "Connected acme as other-team. That name matches the account on ops. Right?",
      undo: { revoke: true },
    });
  });

  it("the old 'looks like ...'s account' wording is gone", () => {
    const connections = [conn("gmail", "work", "bob@example.com", "bob@example.com"), conn("gmail", "bob", "x@example.com", "x@example.com")];
    expect(describeConnected({ service: "gmail", nickname: "bob", connections }).text).not.toMatch(/looks like/);
  });

  it("a duplicate is reported before a lookalike when both apply", () => {
    const connections = [conn("gmail", "work", "bob@example.com", "bob@example.com"), conn("gmail", "bob", "bob@example.com", "bob@example.com")];
    const result = describeConnected({ service: "gmail", nickname: "bob", connections });
    expect(result.undo).toEqual({ revoke: false });
    expect(result.text).toMatch(/same Gmail account as work/);
  });

  it("does not modify the connection list", () => {
    const connections = [conn("gmail", "work", "bob@example.com", "bob@example.com"), conn("gmail", "bob", "x@example.com", "x@example.com")];
    const before = JSON.stringify(connections);
    describeConnected({ service: "gmail", nickname: "bob", connections });
    expect(JSON.stringify(connections)).toBe(before);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// S5, S6, S8: Undo

describe("undoConnection (S5, S6, S8)", () => {
  function setup(disconnect: (...args: unknown[]) => Promise<unknown>) {
    const log: string[] = [];
    const button = { disabled: false };
    const showStatus = vi.fn((...args: unknown[]) => void log.push(`status:${String(args[2])}:${String(args[1])}`));
    const spy = vi.fn(async (...args: unknown[]) => {
      try {
        return await disconnect(...args);
      } finally {
        log.push("disconnect-settled");
      }
    });
    return { log, button, showStatus, disconnect: spy };
  }
  const run = (s: ReturnType<typeof setup>, revoke: boolean, service = "gmail", nickname = "second") =>
    page.undoConnection({ button: s.button, service, nickname, revoke, disconnect: s.disconnect, showStatus: s.showStatus });

  it("is disabled while the disconnect runs, and calls disconnect without a confirm prompt", async () => {
    const gate = deferred<boolean>();
    const s = setup(() => gate.promise);
    const running = run(s, true);
    expect(s.button.disabled).toBe(true);
    expect(s.disconnect).toHaveBeenCalledTimes(1);
    expect(s.disconnect).toHaveBeenCalledWith("gmail", "second", { confirm: false, revoke: true });
    expect(s.showStatus).not.toHaveBeenCalled();
    gate.resolve(true);
    await running;
  });

  it("passes revoke: false for a duplicate's Undo and revoke: true for a lookalike's, as the model says", async () => {
    const dupRows = [conn("gmail", "work", "sam@example.com"), conn("gmail", "second", "sam@example.com")];
    const lookRows = [conn("gmail", "work", "bob@example.com", "bob@example.com"), conn("gmail", "bob", "x@example.com", "x@example.com")];
    const dup = page.describeConnected({ service: "gmail", nickname: "second", connections: dupRows, existedBefore: false });
    const look = page.describeConnected({ service: "gmail", nickname: "bob", connections: lookRows, existedBefore: false });

    const a = setup(async () => true);
    await run(a, dup.undo.revoke, "gmail", "second");
    expect(a.disconnect).toHaveBeenCalledWith("gmail", "second", { confirm: false, revoke: false });

    const b = setup(async () => true);
    await run(b, look.undo.revoke, "gmail", "bob");
    expect(b.disconnect).toHaveBeenCalledWith("gmail", "bob", { confirm: false, revoke: true });
  });

  it("after a successful Undo, shows 'Removed <nickname>.' as ok, only after disconnect (and its re-render) finished", async () => {
    const gate = deferred<boolean>();
    const s = setup(() => gate.promise);
    const running = run(s, false, "notion", "home");
    await Promise.resolve();
    expect(s.showStatus).not.toHaveBeenCalled();
    gate.resolve(true);
    await running;
    expect(s.showStatus).toHaveBeenCalledTimes(1);
    expect(s.showStatus).toHaveBeenCalledWith("notion", "Removed home.", "ok");
    expect(s.log).toEqual(["disconnect-settled", "status:ok:Removed home."]);
  });

  it("re-enables the button when disconnect reports failure, and does not claim Removed", async () => {
    const s = setup(async () => false);
    await run(s, true);
    expect(s.button.disabled).toBe(false);
    expect(s.showStatus).not.toHaveBeenCalledWith(expect.anything(), expect.stringMatching(/^Removed/), "ok");
    expect(s.showStatus).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), "ok");
  });

  it("re-enables the button when disconnect rejects, and does not reject itself", async () => {
    const s = setup(async () => {
      throw new Error("revoke failed");
    });
    await expect(run(s, true)).resolves.toBeUndefined();
    expect(s.button.disabled).toBe(false);
    expect(s.showStatus).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), "ok");
  });

  it("stays disabled until the failure is known (not re-enabled early)", async () => {
    const gate = deferred<boolean>();
    const s = setup(() => gate.promise);
    const running = run(s, true);
    await Promise.resolve();
    expect(s.button.disabled).toBe(true);
    gate.resolve(false);
    await running;
    expect(s.button.disabled).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// S9: renderVersion characterisation (passes today; the oracle is the current output written out as literals)

describe("renderVersion (S9)", () => {
  const COMMIT = "0123456789abcdef0123456789abcdef01234567";
  type Part = string | { tag: string; href: string; textContent: string };
  const makeTarget = () => {
    const target = {
      textContent: "untouched",
      parts: [] as Part[],
      append(...parts: Part[]) {
        target.parts.push(...parts);
      },
    };
    return target;
  };
  const info = (over: Record<string, unknown> = {}) => ({
    splitmind: { commit: COMMIT, dirty: false },
    openconnector: { version: "1.2.3" },
    patches: [{ id: "0001" }, { id: "0002" }, { id: "0003" }],
    ...over,
  });

  beforeEach(() => {
    vi.stubGlobal("document", { createElement: (tag: string) => ({ tag, href: "", textContent: "" }) });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("full info: 'SplitMind ' + a GitHub link on the 7-char commit + the rest", () => {
    const target = makeTarget();
    page.renderVersion(target, info());
    expect(target.textContent).toBe("SplitMind ");
    expect(target.parts).toEqual([
      { tag: "a", href: `https://github.com/samfeder/SplitMind/commit/${COMMIT}`, textContent: "0123456" },
      " · OpenConnector 1.2.3 · 3 patches",
    ]);
  });

  it("marks a dirty tree", () => {
    const target = makeTarget();
    page.renderVersion(target, info({ splitmind: { commit: COMMIT, dirty: true } }));
    expect(target.parts[1]).toBe(" (dirty) · OpenConnector 1.2.3 · 3 patches");
  });

  it("zero patches", () => {
    const target = makeTarget();
    page.renderVersion(target, info({ patches: [] }));
    expect(target.parts[1]).toBe(" · OpenConnector 1.2.3 · 0 patches");
  });

  it.each(["unknown", "abc1234", "0123456789ABCDEF0123456789ABCDEF01234567", `${COMMIT}0`])(
    "commit %j is not a 40-char lowercase hex sha: plain text, no link",
    (commit) => {
      const target = makeTarget();
      page.renderVersion(target, info({ splitmind: { commit, dirty: false } }));
      expect(target.textContent).toBe("SplitMind ");
      expect(target.parts).toEqual([commit.slice(0, 7), " · OpenConnector 1.2.3 · 3 patches"]);
    },
  );

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["a string", "nope"],
    ["an empty object", {}],
    ["no splitmind", { openconnector: { version: "1" }, patches: [] }],
    ["no openconnector", { splitmind: { commit: COMMIT }, patches: [] }],
    ["no patches", { splitmind: { commit: COMMIT }, openconnector: { version: "1" } }],
    ["patches not an array", { splitmind: { commit: COMMIT }, openconnector: { version: "1" }, patches: "3" }],
    ["a numeric commit", { splitmind: { commit: 123 }, openconnector: { version: "1" }, patches: [] }],
    ["a numeric version", { splitmind: { commit: COMMIT }, openconnector: { version: 1 }, patches: [] }],
  ])("does nothing for %s", (_name, body) => {
    const target = makeTarget();
    expect(() => page.renderVersion(target, body)).not.toThrow();
    expect(target.textContent).toBe("untouched");
    expect(target.parts).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// S3, S4, S10: markup and call-site changes. Static, because there is no DOM to render into.

describe("setup page markup (S3, S4, S10, static)", () => {
  const stylesheet = /<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? "";

  it("S3: the card status container is a div.status, not a p", () => {
    expect(script).toMatch(/el\(\s*"div"\s*,\s*\{[^}]*className:\s*"status"/);
    expect(script).not.toMatch(/el\(\s*"p"\s*,\s*\{[^}]*className:\s*"status"/);
    expect(script).toMatch(/role:\s*"status"/);
  });

  it("S3: the .status CSS stays element-agnostic and still has every rule", () => {
    expect(stylesheet).not.toBe("");
    expect(stylesheet).not.toMatch(/(?:^|[\s,>+~}])(?:p|div|span)\.status/);
    expect(stylesheet).toMatch(/(?:^|[\s,}])\.status\[data-kind="ok"\]/);
    expect(stylesheet).toMatch(/(?:^|[\s,}])\.status\[data-kind="error"\]/);
    expect(stylesheet).toMatch(/(?:^|[\s,}])\.status\[data-kind="warn"\]/);
    expect(stylesheet).toMatch(/(?:^|[\s,}])\.status:empty/);
  });

  it("S4: explainError no longer takes status, and its call site stops passing it", () => {
    const calls = [...script.matchAll(/\bexplainError\(\{([^}]*)\}\)/g)].map((match) => match[1]);
    expect(calls.length).toBeGreaterThanOrEqual(1);
    for (const args of calls) expect(args).not.toMatch(/\bstatus\b/);
    const definition = /export function explainError\(([^)]*)\)/.exec(script)?.[1] ?? "";
    expect(definition).not.toMatch(/\bstatus\b/);
  });

  it("S10: #version has no inline style; its font-size lives in the stylesheet", () => {
    const tag = /<[^>]*\bid="version"[^>]*>/.exec(html)?.[0] ?? "";
    expect(tag).not.toBe("");
    expect(tag).not.toMatch(/\bstyle\s*=/);
    expect(stylesheet).toMatch(/#version[^{}]*\{[^}]*font-size:\s*13px/);
  });
});
