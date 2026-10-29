import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const source = await readFile(
  new URL("../public/app.js", import.meta.url),
  "utf8",
);
const boot = source.slice(
  source.indexOf("async function boot()"),
  source.lastIndexOf("boot();"),
);
describe("explicit browser backend selection", () => {
  it.each([null, "openai", "gemini"])(
    "boots with selection %s without inferring a backend",
    async (selectedBackend) => {
      const createSession = vi.fn(async () => {});
      const refreshSessionList = vi.fn(async () => {});
      const state: {
        newSessionBackend: string | null;
        sessionId: string | null;
      } = { newSessionBackend: null, sessionId: null };
      const selector = { value: "" };
      await runInNewContext(boot + "\nboot()", {
        requestJson: async () => ({ selectedBackend }),
        state,
        elements: { backendSelect: selector },
        refreshSessionList,
        createSession,
        localStorage: { getItem: () => null },
        SESSION_STORAGE_KEY: "session",
        promptEditor: { commands: { focus() {} } },
        updateComposerState() {},
        addActivity: vi.fn(),
      });
      expect(state.newSessionBackend).toBe(selectedBackend);
      expect(selector.value).toBe(selectedBackend ?? "");
      expect(refreshSessionList).toHaveBeenCalledTimes(1);
      expect(createSession).toHaveBeenCalledTimes(selectedBackend ? 1 : 0);
    },
  );
  it("can load an existing session even when no new-session backend is selected", async () => {
    const createSession = vi.fn();
    const loadSession = vi.fn(async () => {});
    await runInNewContext(boot + "\nboot()", {
      requestJson: async () => ({ selectedBackend: null }),
      state: {},
      elements: { backendSelect: {} },
      refreshSessionList: async () => {},
      createSession,
      loadSession,
      localStorage: {
        getItem: (key: string) => (key === "session" ? "saved-session" : null),
      },
      SESSION_STORAGE_KEY: "session",
      headStorageKey: () => "head",
      promptEditor: { commands: { focus() {} } },
      updateComposerState() {},
      addActivity: vi.fn(),
    });
    expect(loadSession).toHaveBeenCalledTimes(1);
    expect(createSession).not.toHaveBeenCalled();
  });
});
