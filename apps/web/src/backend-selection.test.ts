import { describe, expect, it, vi } from "vitest";

const { bootApp, SESSION_STORAGE_KEY } = (await import(
  new URL("../public/stream.js", import.meta.url).href
)) as {
  SESSION_STORAGE_KEY: string;
  bootApp(deps: {
    state: {
      newSessionBackend: string | null;
      sessionId: string | null;
      headTurnId?: string | null;
    };
    syncSelectedBackend(backendId: string | null): void;
    storage: {
      getItem(key: string): string | null;
      removeItem?(key: string): void;
    };
    fetchHealth(): Promise<{ selectedBackend: string | null }>;
    refreshSessionList(): Promise<void>;
    loadSession(): Promise<void>;
    createSession(): Promise<void>;
    updateComposerState(): void;
    focusPrompt(): void;
    reportError(message: string): void;
  }): Promise<void>;
};

describe("explicit browser backend selection", () => {
  it.each([null, "openai", "gemini"])(
    "boots with selection %s without inferring a backend",
    async (selectedBackend) => {
      const createSession = vi.fn(async () => {});
      const refreshSessionList = vi.fn(async () => {});
      const loadSession = vi.fn(async () => {});
      const syncSelectedBackend = vi.fn();
      const state: {
        newSessionBackend: string | null;
        sessionId: string | null;
      } = { newSessionBackend: null, sessionId: null };

      await bootApp({
        state,
        syncSelectedBackend,
        storage: { getItem: () => null },
        fetchHealth: async () => ({ selectedBackend }),
        refreshSessionList,
        loadSession,
        createSession,
        updateComposerState() {},
        focusPrompt() {},
        reportError: vi.fn(),
      });

      expect(state.newSessionBackend).toBe(selectedBackend);
      expect(syncSelectedBackend).toHaveBeenCalledWith(selectedBackend);
      expect(refreshSessionList).toHaveBeenCalledTimes(1);
      expect(createSession).toHaveBeenCalledTimes(selectedBackend ? 1 : 0);
    },
  );

  it("can load an existing session even when no new-session backend is selected", async () => {
    const createSession = vi.fn(async () => {});
    const loadSession = vi.fn(async () => {});
    const state = {
      newSessionBackend: null as string | null,
      sessionId: null as string | null,
      headTurnId: null as string | null,
    };

    await bootApp({
      state,
      syncSelectedBackend() {},
      storage: {
        getItem: (key: string) =>
          key === SESSION_STORAGE_KEY ? "saved-session" : null,
      },
      fetchHealth: async () => ({ selectedBackend: null }),
      refreshSessionList: async () => {},
      loadSession,
      createSession,
      updateComposerState() {},
      focusPrompt() {},
      reportError: vi.fn(),
    });

    expect(state.sessionId).toBe("saved-session");
    expect(loadSession).toHaveBeenCalledTimes(1);
    expect(createSession).not.toHaveBeenCalled();
  });
});
