export const SESSION_STORAGE_KEY = "mas-chat.session-id";
export const BACKEND_STORAGE_KEY = "mas-chat.new-session-backend";

export function headStorageKey(sessionId) {
  return `mas-chat.session-head.${sessionId}`;
}

export async function requestJson(url, options, fetchImpl = fetch) {
  const response = await fetchImpl(url, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(body.error?.message || `HTTP ${response.status}`);
  }
  return body;
}

export async function fetchStream(url, options, controller, fetchImpl = fetch) {
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } catch (error) {
    controller.signal.throwIfAborted();
    if (error instanceof TypeError) {
      throw new Error(`无法建立本地服务的生成连接：${error.message}`, {
        cause: error,
      });
    }
    throw error;
  }
}

export async function consumeSse(response, { signal, onEvent } = {}) {
  signal?.throwIfAborted();
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(
      body.error?.message || `Stream failed: HTTP ${response.status}`,
    );
  }
  if (!response.body) {
    throw new Error("Stream failed: response has no body");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let terminal = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      signal?.throwIfAborted();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const frames = buffer.split("\n\n");
      buffer = frames.pop() || "";
      for (const frame of frames) {
        const data = frame
          .split("\n")
          .find((line) => line.startsWith("data: "));
        if (!data) continue;
        const event = JSON.parse(data.slice(6));
        if (event.kind === "error") {
          throw new Error(event.error?.message || "stream error");
        }
        onEvent?.(event);
        terminal ||= event.kind === "terminal";
      }
      if (done) break;
    }
    return { terminal };
  } finally {
    if (!terminal) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createStreamController(deps) {
  const {
    state,
    fetchImpl = fetch,
    storage = localStorage,
    setStatus,
    updateComposerState,
    clearActivityLog,
    addActivity,
    addMessage,
    renderSession,
    refreshSessionList,
    prepareForkDisplay,
    handleEvent,
    getPromptMarkdown,
    clearPrompt,
    focusPrompt,
    onStreamStart,
    onTurnCompleted,
  } = deps;

  let creatingSession = false;

  function beginStream() {
    if (state.pollTimer !== null) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
    state.streamAbortController?.abort();
    const controller = new AbortController();
    state.streamAbortController = controller;
    state.streamGeneration += 1;
    state.running = true;
    setStatus("in_progress");
    updateComposerState();
    return controller;
  }

  function ownsStream(controller) {
    return (
      state.streamAbortController === controller &&
      !controller.signal.aborted &&
      !state.stopRequested
    );
  }

  function finishStream(controller) {
    if (state.streamAbortController !== controller || state.stopRequested) {
      return false;
    }
    state.streamAbortController = null;
    state.running = false;
    updateComposerState();
    return true;
  }

  function detachStream() {
    if (state.pollTimer !== null) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
    state.streamAbortController?.abort();
    state.streamAbortController = null;
    state.streamGeneration += 1;
    state.running = false;
    state.canStop = false;
    state.stopRequested = false;
    updateComposerState();
  }

  async function reloadAfterStream(controller, { markFailed = false } = {}) {
    state.headTurnId = null;
    try {
      await loadSession(null, { recover: false, signal: controller.signal });
    } catch (reloadError) {
      if (!ownsStream(controller)) return;
      if (markFailed) setStatus("failed");
      addActivity("恢复", reloadError.message);
    }
  }

  async function attachIfNeeded(view) {
    if (view.recovery === "running") {
      state.pollTimer = setTimeout(() => {
        if (!state.running) {
          loadSession(state.headTurnId).catch((error) =>
            addActivity("错误", error.message),
          );
        }
      }, 1500);
      return;
    }
    if (view.recovery !== "attachable") return;
    const abortController = beginStream();
    try {
      addActivity("连接", "尝试恢复运行中的响应");
      const response = await fetchStream(
        `/api/sessions/${state.sessionId}/attach`,
        {},
        abortController,
        fetchImpl,
      );
      const result = await consumeSse(response, {
        signal: abortController.signal,
        onEvent: handleEvent,
      });
      if (!ownsStream(abortController)) return;
      if (result.terminal) {
        const completedSessionId = state.sessionId;
        state.headTurnId = null;
        await loadSession(null, {
          recover: false,
          signal: abortController.signal,
        });
        onTurnCompleted?.(completedSessionId);
      }
    } catch (error) {
      if (!ownsStream(abortController)) return;
      addActivity("连接", error.message);
      await reloadAfterStream(abortController);
    } finally {
      finishStream(abortController);
    }
  }

  async function loadSession(headTurnId = state.headTurnId, options = {}) {
    const sessionId = state.sessionId;
    const generation = state.streamGeneration;
    const current = () =>
      state.sessionId === sessionId && state.streamGeneration === generation;
    if (state.pollTimer !== null) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
    const query = headTurnId ? `?head=${encodeURIComponent(headTurnId)}` : "";
    let view;
    try {
      view = await requestJson(
        `/api/sessions/${sessionId}${query}`,
        { signal: options.signal },
        fetchImpl,
      );
    } catch (error) {
      if (!current()) return;
      options.signal?.throwIfAborted();
      if (!headTurnId || !/unknown visible turn/i.test(error.message)) {
        throw error;
      }
      state.headTurnId = null;
      storage.removeItem(headStorageKey(state.sessionId));
      try {
        view = await requestJson(
          `/api/sessions/${sessionId}`,
          { signal: options.signal },
          fetchImpl,
        );
      } catch (reloadError) {
        if (!current()) return;
        throw reloadError;
      }
    }
    if (!current()) return;
    options.signal?.throwIfAborted();
    renderSession(view);
    if (options.recover !== false) {
      await attachIfNeeded(view);
    }
    try {
      await refreshSessionList(current);
    } catch (error) {
      if (current()) throw error;
    }
  }

  async function createSession() {
    if (creatingSession || state.stopRequested) return;
    if (!state.newSessionBackend) throw new Error("请先选择新会话后端");
    detachStream();
    creatingSession = true;
    try {
      const result = await requestJson(
        "/api/sessions",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ backend: state.newSessionBackend }),
        },
        fetchImpl,
      );
      state.sessionId = result.sessionId;
      state.headTurnId = null;
      storage.setItem(SESSION_STORAGE_KEY, state.sessionId);
      await loadSession();
    } finally {
      creatingSession = false;
    }
  }

  async function sendPrompt(event) {
    event.preventDefault();
    if (state.running || creatingSession) return;
    const prompt = getPromptMarkdown().trim();
    if (!prompt) return;
    if (!state.sessionId) {
      try {
        await createSession();
      } catch (error) {
        addActivity("错误", error.message);
        return;
      }
    }
    const abortController = beginStream();
    addMessage({ id: `local-user-${Date.now()}`, role: "user", text: prompt });
    clearPrompt();
    clearActivityLog?.();
    onStreamStart?.();
    try {
      const endpoint = state.forkSourceTurnId
        ? `/api/sessions/${state.sessionId}/turns/${encodeURIComponent(state.forkSourceTurnId)}/fork`
        : `/api/sessions/${state.sessionId}/turn`;
      const response = await fetchStream(
        endpoint,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            state.forkSourceTurnId
              ? { prompt }
              : { prompt, parentTurnId: state.headTurnId },
          ),
        },
        abortController,
        fetchImpl,
      );
      if (!ownsStream(abortController)) return;
      if (state.forkSourceTurnId && response.ok) {
        const forkedSessionId = response.headers.get("X-MAS-Chat-Session-Id");
        if (!forkedSessionId) {
          throw new Error("Fork response did not provide a session ID");
        }
        state.sessionId = forkedSessionId;
        state.headTurnId = null;
        storage.setItem(SESSION_STORAGE_KEY, forkedSessionId);
      }
      await consumeSse(response, {
        signal: abortController.signal,
        onEvent: handleEvent,
      });
      if (!ownsStream(abortController)) return;
      const completedSessionId = state.sessionId;
      state.forkSourceTurnId = null;
      state.headTurnId = null;
      await loadSession(null, {
        recover: false,
        signal: abortController.signal,
      });
      onTurnCompleted?.(completedSessionId);
    } catch (error) {
      if (!ownsStream(abortController)) return;
      addActivity("错误", error.message);
      await reloadAfterStream(abortController, { markFailed: true });
    } finally {
      if (finishStream(abortController) && !abortController.signal.aborted) {
        focusPrompt();
      }
    }
  }

  async function retryTurn(turnId) {
    if (state.running) return;
    const abortController = beginStream();
    clearActivityLog?.();
    const prompt = state.userMessages.get(turnId)?.text;
    if (prompt) prepareForkDisplay(turnId, prompt);
    onStreamStart?.();
    try {
      const response = await fetchStream(
        `/api/sessions/${state.sessionId}/turns/${encodeURIComponent(turnId)}/retry`,
        { method: "POST" },
        abortController,
        fetchImpl,
      );
      await consumeSse(response, {
        signal: abortController.signal,
        onEvent: handleEvent,
      });
      if (!ownsStream(abortController)) return;
      const completedSessionId = state.sessionId;
      state.headTurnId = null;
      await loadSession(null, {
        recover: false,
        signal: abortController.signal,
      });
      onTurnCompleted?.(completedSessionId);
    } catch (error) {
      if (!ownsStream(abortController)) return;
      addActivity("错误", error.message);
      await reloadAfterStream(abortController);
    } finally {
      if (finishStream(abortController) && !abortController.signal.aborted) {
        focusPrompt();
      }
    }
  }

  async function editTurn(turnId, prompt) {
    if (state.running) return;
    const abortController = beginStream();
    prepareForkDisplay(turnId, prompt);
    updateComposerState();
    clearActivityLog?.();
    onStreamStart?.();
    try {
      const response = await fetchStream(
        `/api/sessions/${state.sessionId}/turns/${encodeURIComponent(turnId)}/edit`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt }),
        },
        abortController,
        fetchImpl,
      );
      await consumeSse(response, {
        signal: abortController.signal,
        onEvent: handleEvent,
      });
      if (!ownsStream(abortController)) return;
      const completedSessionId = state.sessionId;
      state.headTurnId = null;
      await loadSession(null, {
        recover: false,
        signal: abortController.signal,
      });
      onTurnCompleted?.(completedSessionId);
    } catch (error) {
      if (!ownsStream(abortController)) return;
      addActivity("错误", error.message);
      await reloadAfterStream(abortController);
    } finally {
      if (finishStream(abortController) && !abortController.signal.aborted) {
        focusPrompt();
      }
    }
  }

  async function stopGeneration() {
    if (
      !state.sessionId ||
      state.stopRequested ||
      (!state.running && !state.canStop)
    ) {
      return;
    }
    const abortController = state.streamAbortController;
    state.running = true;
    state.stopRequested = true;
    updateComposerState();
    addActivity("停止", "正在停止生成");
    let remoteStopped = false;
    try {
      const result = await requestJson(
        `/api/sessions/${state.sessionId}/cancel`,
        { method: "POST" },
        fetchImpl,
      );
      remoteStopped =
        result.kind === "terminal" || result.status === "cancelled";
      addActivity("停止", "生成已停止");
    } catch (error) {
      addActivity("停止", error.message);
    } finally {
      abortController?.abort();
      if (state.streamAbortController === abortController) {
        state.streamAbortController = null;
      }
      state.canStop = false;
      try {
        await loadSession(null, { recover: false });
      } catch (reloadError) {
        addActivity("恢复", reloadError.message);
      }
      if (!remoteStopped) {
        addActivity("停止", "已断开当前生成连接");
      }
      state.running = false;
      state.stopRequested = false;
      updateComposerState();
    }
  }

  return {
    attachIfNeeded,
    createSession,
    detachStream,
    editTurn,
    loadSession,
    retryTurn,
    sendPrompt,
    stopGeneration,
  };
}

export async function bootApp({
  state,
  backendSelect,
  storage = localStorage,
  fetchHealth,
  refreshSessionList,
  loadSession,
  createSession,
  updateComposerState,
  focusPrompt,
  addActivity,
}) {
  try {
    const config = await fetchHealth();
    const storedBackend = storage.getItem?.(BACKEND_STORAGE_KEY) ?? null;
    state.newSessionBackend = config.selectedBackend ?? storedBackend ?? null;
    backendSelect.value = state.newSessionBackend ?? "";
    await refreshSessionList();
    const savedSessionId = storage.getItem(SESSION_STORAGE_KEY);
    if (savedSessionId) {
      state.sessionId = savedSessionId;
      state.headTurnId = storage.getItem(headStorageKey(savedSessionId));
      try {
        await loadSession();
      } catch {
        state.sessionId = null;
        storage.removeItem(SESSION_STORAGE_KEY);
        if (state.newSessionBackend) await createSession();
      }
    } else if (state.newSessionBackend) {
      await createSession();
    }
    updateComposerState();
    focusPrompt();
  } catch (error) {
    addActivity("错误", error.message);
  }
}
