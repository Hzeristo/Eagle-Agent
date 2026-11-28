import { createIcon } from "./icons.js";
import { renderRichText } from "./markdown.js";
import { createProcessTimeline } from "./process.js";
import { projectSanitizedPartsForWeb } from "../dist/process-format.js";

function utf8ByteLength(text) {
  return new TextEncoder().encode(text).byteLength;
}

function formatUsd(amount) {
  const num = typeof amount === "number" && Number.isFinite(amount) ? amount : 0;
  return `$${num.toFixed(4)}`;
}

function formatInt(num) {
  return typeof num === "number" && Number.isFinite(num)
    ? num.toLocaleString("en-US")
    : "0";
}

function roleDisplayName(role) {
  switch (role) {
    case "bot":
      return "常驻席位 (Resident Bot)";
    case "worker":
      return "后台任务 (Worker)";
    case "sidecar":
      return "摘要与反刍 (Sidecar / Dream)";
    default:
      return String(role);
  }
}

/**
 * Right Pane 4-Tab Workbench Inspector:
 * 1. `board`: `BOARD.md` Live 3-Way Editor + `409` Conflict Resolver + Section Archive + `<live_state>`;
 * 2. `jobs`: Worker Task Console (Direct Dispatch, Status Filter, Live Step Peek, Steer/Preempt/Cancel, Disposition);
 * 3. `memory`: 4-Layer Memory Browser & Managed Editor, Quick Inbox Note, Panoramic Search, Manual `Dream` Consolidation;
 * 4. `billing`: Daily Worker Spend Breaker, 3D Role-Segmented Usage Ledger, & `180k` Context Folding Water-Level Inspector.
 */
export function createRightWorkbenchController({
  elements,
  store,
  api,
  onOpenRef,
  onRefreshStatus,
  reportError,
}) {
  elements.rightCloseBtn.addEventListener("click", () => {
    store.dispatch({ type: "TOGGLE_PANE", pane: "right", collapsed: true });
  });

  for (const tabBtn of elements.tabButtons) {
    tabBtn.addEventListener("click", () => {
      const tab = tabBtn.dataset.tab;
      if (
        tab === "board" ||
        tab === "jobs" ||
        tab === "memory" ||
        tab === "billing"
      ) {
        store.dispatch({ type: "SET_RIGHT_TAB", tab });
        void ensureTabDataLoaded(tab);
      }
    });
  }

  async function loadBoard() {
    if (store.getState().connection === "migration_required") return;
    try {
      const res = await api.requestJson("/api/board");
      const boardObj = res.board ?? {};
      store.dispatch({
        type: "BOARD_LOADED",
        board: {
          content: String(boardObj.content ?? ""),
          revision: Number(boardObj.revision ?? 0),
          sections: Array.isArray(boardObj.sections) ? boardObj.sections : [],
          updatedAt: String(boardObj.updatedAt ?? ""),
          liveStateXml: String(res.liveStateXml ?? ""),
        },
      });
    } catch (error) {
      reportError(error instanceof Error ? error.message : String(error));
    }
  }

  async function loadJobs() {
    if (store.getState().connection === "migration_required") return;
    try {
      const res = await api.requestJson("/api/jobs?limit=100");
      if (Array.isArray(res.jobs)) {
        store.dispatch({ type: "JOBS_LOADED", jobs: res.jobs });
        const selected =
          store.getState().selectedJobId ?? res.jobs[0]?.jobId ?? null;
        if (selected) {
          await loadJobDetail(selected);
        }
      }
    } catch (error) {
      reportError(error instanceof Error ? error.message : String(error));
    }
  }

  async function loadJobDetail(jobId) {
    if (!jobId || store.getState().connection === "migration_required") return;
    try {
      const res = await api.requestJson(
        `/api/jobs/${encodeURIComponent(jobId)}?includeTurns=1`,
      );
      if (res.job) {
        store.dispatch({
          type: "JOB_DETAIL_LOADED",
          detail: {
            job: res.job,
            isRunning: res.isRunning === true,
            ...(res.deliverable !== undefined
              ? { deliverable: res.deliverable }
              : {}),
            ...(Array.isArray(res.turns) ? { turns: res.turns } : {}),
            relatedRefs: Array.isArray(res.relatedRefs) ? res.relatedRefs : [],
            liveSteps: [],
            liveAnswerText: "",
          },
        });
      }
    } catch (error) {
      reportError(error instanceof Error ? error.message : String(error));
    }
  }

  async function loadMemoryIndex() {
    if (store.getState().connection === "migration_required") return;
    try {
      const index = await api.requestJson("/api/memory/index");
      store.dispatch({ type: "MEMORY_INDEX_LOADED", index });
      if (!store.getState().memoryActiveFile) {
        await loadMemoryFile("MEMORY.md");
      }
    } catch (error) {
      reportError(error instanceof Error ? error.message : String(error));
    }
  }

  async function loadMemoryFile(relPath) {
    try {
      const span = await api.requestJson(
        `/api/memory/read?path=${encodeURIComponent(relPath)}`,
      );
      store.dispatch({
        type: "MEMORY_FILE_LOADED",
        file: {
          path: String(span.path ?? relPath),
          content: String(span.content ?? ""),
          totalLines: Number(span.totalLines ?? 0),
        },
      });
    } catch (error) {
      reportError(error instanceof Error ? error.message : String(error));
    }
  }

  async function inspectContextTarget(targetId) {
    if (!targetId) return;
    store.dispatch({ type: "SET_RIGHT_TAB", tab: "billing" });
    try {
      const res = await api.requestJson(
        `/api/inspect/${encodeURIComponent(targetId)}`,
      );
      store.dispatch({
        type: "CONTEXT_REPORT_LOADED",
        targetId,
        report: res.report ?? null,
      });
    } catch (error) {
      store.dispatch({
        type: "CONTEXT_REPORT_LOADED",
        targetId,
        report: null,
      });
      reportError(error instanceof Error ? error.message : String(error));
    }
  }

  async function ensureTabDataLoaded(tab) {
    if (tab === "board") await loadBoard();
    else if (tab === "jobs") await loadJobs();
    else if (tab === "memory") await loadMemoryIndex();
    else if (tab === "billing") {
      await onRefreshStatus();
      const target =
        store.getState().contextTargetId ?? store.getState().selectedBotId;
      if (target) await inspectContextTarget(target);
    }
  }

  /* ========================= TAB 1: BOARD.md + <live_state> ========================= */
  function buildBoardDom() {
    const pane = elements.boardPane;
    pane.innerHTML = `
      <div class="wb-section-head">
        <div class="wb-stat-chips">
          <span id="wb-board-rev" class="session-tag">rev 0</span>
          <span id="wb-board-lines" class="wb-muted-meta">0 / 120 行</span>
          <span id="wb-board-bytes" class="wb-muted-meta">0 / 8192 B</span>
        </div>
        <div class="wb-row-actions">
          <button id="wb-board-refresh" type="button" class="wb-mini-btn">刷新</button>
          <button id="wb-board-save" type="button" class="wb-mini-btn primary">保存三路合并</button>
        </div>
      </div>
      <div id="wb-board-conflict" class="wb-conflict-box" hidden></div>
      <textarea id="wb-board-editor" class="wb-code-editor" spellcheck="false" placeholder="# 工作白板 (BOARD.md)&#10;&#10;## 当前焦点&#10;- ..."></textarea>
      <div class="wb-archive-bar">
        <select id="wb-board-section-select" class="wb-select compact">
          <option value="">选择小节归档下桌…</option>
        </select>
        <input id="wb-board-archive-note" class="wb-input compact" placeholder="结案摘要（可选）" />
        <button id="wb-board-archive-btn" type="button" class="wb-mini-btn">归档</button>
      </div>
      <details class="wb-details-block" open>
        <summary>内核实时态势 <code>&lt;live_state&gt;</code></summary>
        <pre id="wb-live-state-pre" class="wb-mono-pre"></pre>
      </details>
    `;

    const editor = pane.querySelector("#wb-board-editor");
    const linesEl = pane.querySelector("#wb-board-lines");
    const bytesEl = pane.querySelector("#wb-board-bytes");
    const revEl = pane.querySelector("#wb-board-rev");
    const conflictBox = pane.querySelector("#wb-board-conflict");
    const sectionSelect = pane.querySelector("#wb-board-section-select");
    const archiveNote = pane.querySelector("#wb-board-archive-note");
    const archiveBtn = pane.querySelector("#wb-board-archive-btn");
    const refreshBtn = pane.querySelector("#wb-board-refresh");
    const saveBtn = pane.querySelector("#wb-board-save");
    const liveStatePre = pane.querySelector("#wb-live-state-pre");

    function updateMetrics(text) {
      const lineCount = text === "" ? 0 : text.split("\n").length;
      const byteCount = utf8ByteLength(text);
      linesEl.textContent = `${lineCount} / 120 行`;
      linesEl.classList.toggle("danger", lineCount > 120);
      bytesEl.textContent = `${byteCount} / 8192 B`;
      bytesEl.classList.toggle("danger", byteCount > 8192);
    }

    editor.addEventListener("input", () => {
      const board = store.getState().board;
      const nextText = editor.value;
      updateMetrics(nextText);
      store.dispatch({
        type: "BOARD_DRAFT_CHANGED",
        draft: board && nextText === board.content ? undefined : nextText,
      });
    });

    refreshBtn.addEventListener("click", () => {
      store.dispatch({ type: "BOARD_DRAFT_CHANGED", draft: undefined });
      store.dispatch({ type: "BOARD_CONFLICT_CHANGED", conflict: undefined });
      void loadBoard();
    });

    async function submitBoardPatch(baseRevisionOverride) {
      const board = store.getState().board;
      if (!board) return;
      saveBtn.disabled = true;
      try {
        await api.requestJson("/api/board/patch", {
          method: "POST",
          body: {
            baseRevision: baseRevisionOverride ?? board.revision,
            content: editor.value,
            author: "user",
          },
        });
        store.dispatch({ type: "BOARD_DRAFT_CHANGED", draft: undefined });
        store.dispatch({ type: "BOARD_CONFLICT_CHANGED", conflict: undefined });
        await loadBoard();
      } catch (error) {
        if (error?.status === 409 && error?.payload) {
          store.dispatch({
            type: "BOARD_CONFLICT_CHANGED",
            conflict: {
              headRevision: Number(error.payload.headRevision ?? board.revision),
              headContent: String(error.payload.headContent ?? ""),
              conflicts: Array.isArray(error.payload.conflicts)
                ? error.payload.conflicts
                : [],
              message: error.message,
            },
          });
        } else {
          reportError(error instanceof Error ? error.message : String(error));
        }
      } finally {
        saveBtn.disabled = false;
      }
    }

    saveBtn.addEventListener("click", () => void submitBoardPatch());

    archiveBtn.addEventListener("click", async () => {
      const section = sectionSelect.value.trim();
      const board = store.getState().board;
      if (!section || !board) return;
      archiveBtn.disabled = true;
      try {
        await api.requestJson("/api/board/archive", {
          method: "POST",
          body: {
            section,
            baseRevision: board.revision,
            ...(archiveNote.value.trim()
              ? { summaryNote: archiveNote.value.trim() }
              : {}),
            author: "user",
          },
        });
        archiveNote.value = "";
        store.dispatch({ type: "BOARD_DRAFT_CHANGED", draft: undefined });
        await loadBoard();
      } catch (error) {
        reportError(error instanceof Error ? error.message : String(error));
      } finally {
        archiveBtn.disabled = false;
      }
    });

    return function syncBoardView(board) {
      if (!board) return;
      revEl.textContent = `rev ${board.revision}`;
      const displayContent = board.dirtyDraft ?? board.content;
      if (editor.value !== displayContent && document.activeElement !== editor) {
        editor.value = displayContent;
      } else if (board.dirtyDraft === undefined && editor.value !== board.content) {
        editor.value = board.content;
      }
      updateMetrics(editor.value);
      liveStatePre.textContent = board.liveStateXml || "<live_state />";

      const prevSelected = sectionSelect.value;
      sectionSelect.replaceChildren();
      const placeholder = document.createElement("option");
      placeholder.value = "";
      placeholder.textContent = "选择小节归档下桌…";
      sectionSelect.append(placeholder);
      for (const sec of board.sections) {
        const opt = document.createElement("option");
        opt.value = sec.heading || sec.slug;
        opt.textContent = `## ${sec.heading || sec.slug}`;
        sectionSelect.append(opt);
      }
      sectionSelect.value = prevSelected;

      conflictBox.hidden = !board.conflict;
      conflictBox.replaceChildren();
      if (board.conflict) {
        const msg = document.createElement("div");
        msg.className = "wb-conflict-title";
        msg.textContent = `并发写冲突（远端已推进至 rev ${board.conflict.headRevision}）`;
        const btnRow = document.createElement("div");
        btnRow.className = "wb-row-actions";

        const adoptHeadBtn = document.createElement("button");
        adoptHeadBtn.type = "button";
        adoptHeadBtn.className = "wb-mini-btn";
        adoptHeadBtn.textContent = "载入最新 Head";
        adoptHeadBtn.addEventListener("click", () => {
          store.dispatch({ type: "BOARD_DRAFT_CHANGED", draft: undefined });
          store.dispatch({
            type: "BOARD_CONFLICT_CHANGED",
            conflict: undefined,
          });
          void loadBoard();
        });

        const forceBtn = document.createElement("button");
        forceBtn.type = "button";
        forceBtn.className = "wb-mini-btn primary";
        forceBtn.textContent = `以当前草稿基于 rev ${board.conflict.headRevision} 提交`;
        forceBtn.addEventListener("click", () =>
          void submitBoardPatch(board.conflict.headRevision),
        );

        btnRow.append(adoptHeadBtn, forceBtn);
        conflictBox.append(msg, btnRow);
      }
    };
  }

  /* ========================= TAB 2: WORKER TASK CONSOLE ========================= */
  function buildJobsDom() {
    const pane = elements.jobsPane;
    pane.innerHTML = `
      <details id="wb-job-dispatch-details" class="wb-details-block">
        <summary>+ 直接派发后台无面具 Worker 任务</summary>
        <form id="wb-job-form" class="wb-stack-form">
          <textarea name="objective" class="wb-textarea" rows="3" required placeholder="输入明确、可核查的后台任务目标（最长 24 轮工具预算，隔离个人 user.md 记忆）…"></textarea>
          <div class="wb-field-grid">
            <input name="ownerBotId" class="wb-input compact" placeholder="归属席位 (如 astra)" />
            <select name="deliveryPolicy" class="wb-select compact">
              <option value="notify">完成后通知 (notify)</option>
              <option value="stage_silent">静默暂存 (stage_silent)</option>
            </select>
          </div>
          <div class="wb-field-grid">
            <select name="visibility" class="wb-select compact">
              <option value="standard">标准可见 (standard)</option>
              <option value="isolated">双盲隔离核验 (isolated)</option>
            </select>
            <input name="groupId" class="wb-input compact" placeholder="双盲组号 groupId (可选)" />
          </div>
          <input name="refs" class="wb-input compact mono" placeholder="授权证据 Refs (逗号分隔，如 doc:..., board#...)" />
          <div class="wb-row-inline">
            <input id="wb-job-rubrics" name="rubricRefs" class="wb-input compact mono" placeholder="方法论标尺 Rubric Refs" />
            <button id="wb-add-reading-rubric" type="button" class="wb-mini-btn">+ 细读标尺</button>
          </div>
          <div class="wb-row-end">
            <button type="submit" class="wb-mini-btn primary">立即派发任务</button>
          </div>
        </form>
      </details>

      <div class="wb-filter-row">
        <div class="wb-seg-group" role="tablist">
          <button type="button" class="wb-seg-btn" data-filter="all">全部</button>
          <button type="button" class="wb-seg-btn" data-filter="active">运行中</button>
          <button type="button" class="wb-seg-btn" data-filter="pending_disposition">待处置</button>
          <button type="button" class="wb-seg-btn" data-filter="terminal">已归档</button>
        </div>
        <button id="wb-jobs-refresh" type="button" class="wb-mini-btn">刷新</button>
      </div>

      <div id="wb-job-list" class="wb-job-list"></div>
      <div id="wb-job-inspector" class="wb-job-inspector"></div>
    `;

    const form = pane.querySelector("#wb-job-form");
    const rubricsInput = pane.querySelector("#wb-job-rubrics");
    const addRubricBtn = pane.querySelector("#wb-add-reading-rubric");
    const refreshBtn = pane.querySelector("#wb-jobs-refresh");
    const jobListEl = pane.querySelector("#wb-job-list");
    const inspectorEl = pane.querySelector("#wb-job-inspector");
    const filterBtns = [...pane.querySelectorAll(".wb-seg-btn[data-filter]")];

    addRubricBtn.addEventListener("click", () => {
      const token = "mem:topics/reading-craft.md";
      const cur = rubricsInput.value.trim();
      if (!cur.includes(token)) {
        rubricsInput.value = cur ? `${cur}, ${token}` : token;
      }
    });

    for (const btn of filterBtns) {
      btn.addEventListener("click", () => {
        store.dispatch({ type: "SET_JOB_FILTER", filter: btn.dataset.filter });
      });
    }

    refreshBtn.addEventListener("click", () => void loadJobs());

    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const fd = new FormData(form);
      const objective = String(fd.get("objective") ?? "").trim();
      if (!objective) return;
      const ownerBotId =
        String(fd.get("ownerBotId") ?? "").trim() ||
        store.getState().selectedBotId ||
        undefined;
      const deliveryPolicy = String(fd.get("deliveryPolicy") ?? "notify");
      const visibility = String(fd.get("visibility") ?? "standard");
      const groupId = String(fd.get("groupId") ?? "").trim() || undefined;
      const refs = String(fd.get("refs") ?? "")
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const rubricRefs = String(fd.get("rubricRefs") ?? "")
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean);

      try {
        const created = await api.requestJson("/api/jobs", {
          method: "POST",
          body: {
            objective,
            deliveryPolicy,
            visibility,
            refs,
            rubricRefs,
            ...(ownerBotId ? { ownerBotId } : {}),
            ...(groupId ? { groupId } : {}),
          },
        });
        form.reset();
        pane.querySelector("#wb-job-dispatch-details").open = false;
        await loadJobs();
        if (created.job?.jobId) {
          store.dispatch({ type: "SELECT_JOB", jobId: created.job.jobId });
          await loadJobDetail(created.job.jobId);
        }
      } catch (error) {
        reportError(error instanceof Error ? error.message : String(error));
      }
    });

    return function syncJobsView(state) {
      for (const btn of filterBtns) {
        btn.classList.toggle("active", btn.dataset.filter === state.jobFilter);
      }

      const filtered = state.jobs.filter((job) => {
        if (state.jobFilter === "active") {
          return job.status === "queued" || job.status === "running";
        }
        if (state.jobFilter === "pending_disposition") {
          return (
            job.status !== "queued" &&
            job.status !== "running" &&
            job.disposition === "pending"
          );
        }
        if (state.jobFilter === "terminal") {
          return job.disposition !== "pending";
        }
        return true;
      });

      jobListEl.replaceChildren();
      if (filtered.length === 0) {
        const empty = document.createElement("div");
        empty.className = "wb-empty-hint";
        empty.textContent = "当前筛选下暂无后台任务记录。";
        jobListEl.append(empty);
      } else {
        for (const job of filtered) {
          const row = document.createElement("button");
          row.type = "button";
          row.className = `wb-job-card${job.jobId === state.selectedJobId ? " selected" : ""}`;
          row.addEventListener("click", () => {
            store.dispatch({ type: "SELECT_JOB", jobId: job.jobId });
            void loadJobDetail(job.jobId);
          });

          const top = document.createElement("div");
          top.className = "wb-job-card-top";
          const idSpan = document.createElement("code");
          idSpan.textContent = job.jobId;
          const statusTag = document.createElement("span");
          statusTag.className = `session-tag status-${job.status}`;
          statusTag.textContent = job.status;
          top.append(idSpan, statusTag);

          if (job.visibility === "isolated") {
            const isoTag = document.createElement("span");
            isoTag.className = "session-tag";
            isoTag.textContent = "双盲隔离";
            top.append(isoTag);
          }

          const obj = document.createElement("div");
          obj.className = "wb-job-objective";
          obj.textContent = job.objective;

          const meta = document.createElement("div");
          meta.className = "wb-muted-meta";
          meta.textContent = `${job.binding.model}${job.ownerBotId ? ` · @${job.ownerBotId}` : ""} · 处置: ${job.disposition}`;

          row.append(top, obj, meta);
          jobListEl.append(row);
        }
      }

      inspectorEl.replaceChildren();
      const selectedId = state.selectedJobId;
      const detail = selectedId ? state.jobDetailsById[selectedId] : undefined;
      if (!detail) return;

      const { job } = detail;
      const head = document.createElement("div");
      head.className = "wb-section-head";
      const title = document.createElement("strong");
      title.textContent = `任务详情 · ${job.jobId}`;
      const waterBtn = document.createElement("button");
      waterBtn.type = "button";
      waterBtn.className = "wb-mini-btn";
      waterBtn.textContent = "180k 水位";
      waterBtn.addEventListener("click", () =>
        void inspectContextTarget(job.jobId),
      );
      head.append(title, waterBtn);
      inspectorEl.append(head);

      const isActive =
        job.status === "queued" || job.status === "running" || detail.isRunning;
      if (isActive) {
        const steerBox = document.createElement("div");
        steerBox.className = "wb-worker-steer-box";
        const input = document.createElement("input");
        input.className = "wb-input compact";
        input.placeholder = "向运行中 Worker 发送空中纠偏指令…";
        const btnRow = document.createElement("div");
        btnRow.className = "wb-row-actions";

        const sendWorkerSteer = async (mode) => {
          const message = input.value.trim();
          if (!message) return;
          try {
            await api.requestJson(
              `/api/jobs/${encodeURIComponent(job.jobId)}/steer`,
              { method: "POST", body: { message, mode } },
            );
            input.value = "";
            await loadJobDetail(job.jobId);
          } catch (error) {
            reportError(error instanceof Error ? error.message : String(error));
          }
        };

        const steerBtn = document.createElement("button");
        steerBtn.type = "button";
        steerBtn.className = "wb-mini-btn";
        steerBtn.textContent = "步间纠偏";
        steerBtn.addEventListener("click", () => void sendWorkerSteer("steer"));

        const preemptBtn = document.createElement("button");
        preemptBtn.type = "button";
        preemptBtn.className = "wb-mini-btn";
        preemptBtn.textContent = "保前缀抢占";
        preemptBtn.addEventListener(
          "click",
          () => void sendWorkerSteer("preempt_step"),
        );

        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "wb-mini-btn danger";
        cancelBtn.textContent = "取消任务";
        cancelBtn.addEventListener("click", async () => {
          try {
            await api.requestJson(
              `/api/jobs/${encodeURIComponent(job.jobId)}/cancel`,
              { method: "POST", body: {} },
            );
            await loadJobs();
          } catch (error) {
            reportError(error instanceof Error ? error.message : String(error));
          }
        });

        btnRow.append(steerBtn, preemptBtn, cancelBtn);
        steerBox.append(input, btnRow);
        inspectorEl.append(steerBox);
      } else {
        const dispBar = document.createElement("div");
        dispBar.className = "wb-disposition-row";
        const lbl = document.createElement("span");
        lbl.className = "wb-mini-label";
        lbl.textContent = `交付处置 (${job.disposition})：`;
        dispBar.append(lbl);
        for (const [key, text] of [
          ["adopted", "采纳"],
          ["archived", "归档"],
          ["dismissed", "忽略"],
        ]) {
          const b = document.createElement("button");
          b.type = "button";
          b.className = `wb-mini-btn${job.disposition === key ? " active" : ""}`;
          b.textContent = text;
          b.addEventListener("click", async () => {
            try {
              await api.requestJson(
                `/api/jobs/${encodeURIComponent(job.jobId)}/disposition`,
                { method: "POST", body: { disposition: key } },
              );
              await loadJobDetail(job.jobId);
            } catch (error) {
              reportError(
                error instanceof Error ? error.message : String(error),
              );
            }
          });
          dispBar.append(b);
        }
        inspectorEl.append(dispBar);
      }

      if (job.blockedReason) {
        const alert = document.createElement("div");
        alert.className = "wb-inline-alert warn";
        alert.textContent = `受阻原因：${job.blockedReason}`;
        inspectorEl.append(alert);
      }

      const summaryMd =
        (typeof detail.deliverable?.summary === "string" &&
          detail.deliverable.summary) ||
        job.deliverableSummary ||
        detail.liveAnswerText;
      if (summaryMd) {
        const mdBox = document.createElement("div");
        mdBox.className = "wb-deliverable-body message-bubble";
        renderRichText(mdBox, summaryMd);
        inspectorEl.append(mdBox);
      }

      const refChipRow = document.createElement("div");
      refChipRow.className = "wb-inline-refs-row";
      const jobSelfRef = `job:${job.jobId}`;
      const allRefs = [jobSelfRef, ...detail.relatedRefs];
      for (const r of [...new Set(allRefs)]) {
        const c = document.createElement("button");
        c.type = "button";
        c.className = "wb-entity-chip";
        c.textContent = r;
        c.addEventListener("click", () => onOpenRef(r));
        refChipRow.append(c);
      }
      inspectorEl.append(refChipRow);

      if (detail.liveSteps.length > 0) {
        const liveTimeline = createProcessTimeline({
          renderRichText,
          initialSteps: detail.liveSteps.map((s) =>
            s.kind === "reasoning"
              ? {
                  kind: "reasoning",
                  id: s.id,
                  title: s.title,
                  text: s.text ?? "",
                  expandable: Boolean(s.text && s.text.length > 72),
                }
              : {
                  kind: "tool",
                  id: s.id,
                  toolType: "tool",
                  status: s.status ?? "in_progress",
                  icon: "tool",
                  title: s.title,
                },
          ),
          active: true,
        });
        inspectorEl.append(liveTimeline.element);
      } else if (Array.isArray(detail.turns) && detail.turns.length > 0) {
        for (const t of detail.turns) {
          const projected = projectSanitizedPartsForWeb(t.parts, t.provider);
          if (projected.processSteps && projected.processSteps.length > 0) {
            const tl = createProcessTimeline({
              renderRichText,
              initialSteps: projected.processSteps,
              active: t.status === "in_progress" || t.status === "queued",
            });
            inspectorEl.append(tl.element);
          }
        }
      }
    };
  }

  /* ========================= TAB 3: MEMORY & DREAM ========================= */
  function buildMemoryDom() {
    const pane = elements.memoryPane;
    pane.innerHTML = `
      <div class="wb-dream-card">
        <div class="wb-section-head">
          <div>
            <strong>离线反刍整合 (Dream)</strong>
            <div id="wb-friction-badge" class="wb-muted-meta">待消费摩擦信号 0 条</div>
          </div>
          <div class="wb-row-actions">
            <label class="wb-check-label">
              <input id="wb-dream-force" type="checkbox" /> 强制执行
            </label>
            <button id="wb-dream-run" type="button" class="wb-mini-btn primary">触发 Dream</button>
          </div>
        </div>
        <div id="wb-dream-outcome" class="wb-muted-meta" hidden></div>
      </div>

      <details class="wb-details-block">
        <summary>+ 速记写入 <code>memory/inbox/</code></summary>
        <form id="wb-inbox-form" class="wb-stack-form">
          <div class="wb-field-grid">
            <select name="category" class="wb-select compact">
              <option value="observation">观察 (observation)</option>
              <option value="preference">偏好 (preference)</option>
              <option value="correction">纠偏 (correction)</option>
              <option value="bookmark">书签 (bookmark)</option>
            </select>
            <input name="slug" class="wb-input compact" required placeholder="短标题 slug (如 wa2-notes)" />
          </div>
          <textarea name="content" class="wb-textarea" rows="2" required placeholder="记录待后续反刍沉淀的一手线索或偏好…"></textarea>
          <div class="wb-row-end">
            <button type="submit" class="wb-mini-btn primary">追加至 Inbox</button>
          </div>
        </form>
      </details>

      <form id="wb-mem-search-form" class="wb-row-inline">
        <input id="wb-mem-search-q" class="wb-input compact" placeholder="全景检索题要与历史对话轨迹…" />
        <select id="wb-mem-search-scope" class="wb-select compact" style="max-width:108px">
          <option value="all">全域</option>
          <option value="memory">仅记忆</option>
          <option value="transcripts">仅轨迹</option>
        </select>
        <button type="submit" class="wb-mini-btn">检索</button>
      </form>
      <div id="wb-mem-search-results" class="wb-search-results" hidden></div>

      <div class="wb-section-head">
        <span class="wb-mini-label">四层扁平记忆仓文件</span>
        <button id="wb-mem-refresh" type="button" class="wb-mini-btn">刷新索引</button>
      </div>
      <div id="wb-mem-files" class="wb-chip-row"></div>

      <div id="wb-mem-editor-wrap" class="wb-mem-editor-wrap" hidden>
        <div class="wb-section-head">
          <code id="wb-mem-active-path">MEMORY.md</code>
          <button id="wb-mem-save-btn" type="button" class="wb-mini-btn primary">保存受管文件</button>
        </div>
        <textarea id="wb-mem-editor" class="wb-code-editor" spellcheck="false"></textarea>
      </div>
    `;

    const frictionEl = pane.querySelector("#wb-friction-badge");
    const dreamForce = pane.querySelector("#wb-dream-force");
    const dreamBtn = pane.querySelector("#wb-dream-run");
    const dreamOutcomeEl = pane.querySelector("#wb-dream-outcome");
    const inboxForm = pane.querySelector("#wb-inbox-form");
    const searchForm = pane.querySelector("#wb-mem-search-form");
    const searchQ = pane.querySelector("#wb-mem-search-q");
    const searchScope = pane.querySelector("#wb-mem-search-scope");
    const searchResultsEl = pane.querySelector("#wb-mem-search-results");
    const refreshBtn = pane.querySelector("#wb-mem-refresh");
    const filesRow = pane.querySelector("#wb-mem-files");
    const editorWrap = pane.querySelector("#wb-mem-editor-wrap");
    const activePathEl = pane.querySelector("#wb-mem-active-path");
    const saveFileBtn = pane.querySelector("#wb-mem-save-btn");
    const fileEditor = pane.querySelector("#wb-mem-editor");

    dreamBtn.addEventListener("click", async () => {
      store.dispatch({ type: "DREAM_STATE_CHANGED", running: true });
      try {
        const outcome = await api.requestJson("/api/dream", {
          method: "POST",
          body: { force: dreamForce.checked },
        });
        store.dispatch({
          type: "DREAM_STATE_CHANGED",
          running: false,
          outcome,
        });
        await Promise.all([loadMemoryIndex(), onRefreshStatus()]);
      } catch (error) {
        store.dispatch({ type: "DREAM_STATE_CHANGED", running: false });
        reportError(error instanceof Error ? error.message : String(error));
      }
    });

    inboxForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const fd = new FormData(inboxForm);
      try {
        const created = await api.requestJson("/api/memory/note", {
          method: "POST",
          body: {
            category: String(fd.get("category") ?? "observation"),
            slug: String(fd.get("slug") ?? "").trim(),
            content: String(fd.get("content") ?? "").trim(),
          },
        });
        inboxForm.reset();
        await loadMemoryIndex();
        if (created.path) await loadMemoryFile(created.path);
      } catch (error) {
        reportError(error instanceof Error ? error.message : String(error));
      }
    });

    searchForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const q = searchQ.value.trim();
      if (!q) {
        store.dispatch({ type: "MEMORY_SEARCH_LOADED", hits: null });
        return;
      }
      try {
        const res = await api.requestJson("/api/memory/search", {
          method: "POST",
          body: { queries: [q], scope: searchScope.value },
        });
        const cards = [
          ...(Array.isArray(res.memoryHits) ? res.memoryHits : []),
          ...(Array.isArray(res.transcriptHits) ? res.transcriptHits : []),
        ];
        store.dispatch({ type: "MEMORY_SEARCH_LOADED", hits: cards });
      } catch (error) {
        reportError(error instanceof Error ? error.message : String(error));
      }
    });

    refreshBtn.addEventListener("click", () => void loadMemoryIndex());

    saveFileBtn.addEventListener("click", async () => {
      const active = store.getState().memoryActiveFile;
      if (!active) return;
      saveFileBtn.disabled = true;
      try {
        await api.requestJson("/api/memory/write", {
          method: "POST",
          body: { path: active.path, content: fileEditor.value },
        });
        await Promise.all([loadMemoryIndex(), loadMemoryFile(active.path)]);
      } catch (error) {
        reportError(error instanceof Error ? error.message : String(error));
      } finally {
        saveFileBtn.disabled = false;
      }
    });

    let lastLoadedFileKey = "";

    return function syncMemoryView(state) {
      frictionEl.textContent = `待消费摩擦信号 ${state.unconsumedFrictionCount} 条`;
      dreamBtn.disabled = state.dreamRunning;
      dreamBtn.textContent = state.dreamRunning ? "反刍运行中…" : "触发 Dream";

      if (state.lastDreamOutcome) {
        dreamOutcomeEl.hidden = false;
        const st = String(state.lastDreamOutcome.status ?? "completed");
        const summary = String(state.lastDreamOutcome.summary ?? "");
        dreamOutcomeEl.textContent = `最近结果 (${st})：${summary || "已完成索引同步"}`;
      } else {
        dreamOutcomeEl.hidden = true;
      }

      searchResultsEl.hidden = state.memorySearchHits === null;
      searchResultsEl.replaceChildren();
      if (state.memorySearchHits) {
        if (state.memorySearchHits.length === 0) {
          const none = document.createElement("div");
          none.className = "wb-empty-hint";
          none.textContent = "未命中匹配的记忆题要或历史对话。";
          searchResultsEl.append(none);
        } else {
          for (const hit of state.memorySearchHits) {
            const card = document.createElement("div");
            card.className = "wb-search-hit";
            const ref = String(hit.ref ?? hit.path ?? "");
            const refBtn = document.createElement("button");
            refBtn.type = "button";
            refBtn.className = "wb-entity-chip";
            refBtn.textContent = ref;
            refBtn.addEventListener("click", () => {
              if (typeof hit.path === "string") {
                void loadMemoryFile(hit.path);
              } else if (ref) {
                onOpenRef(ref);
              }
            });
            const sum = document.createElement("div");
            sum.className = "wb-search-summary";
            sum.textContent = String(
              hit.summary ?? hit.title ?? hit.preview ?? "",
            );
            card.append(refBtn, sum);
            searchResultsEl.append(card);
          }
        }
      }

      filesRow.replaceChildren();
      const idx = state.memoryIndex;
      const paths = [
        { path: "MEMORY.md", label: "MEMORY.md" },
        { path: "user.md", label: "user.md" },
      ];
      if (idx && Array.isArray(idx.topics)) {
        for (const t of idx.topics) {
          if (typeof t.path === "string") {
            paths.push({
              path: t.path,
              label: `${t.path.replace(/^topics\//, "")}${t.kind === "rubric" ? " [标尺]" : ""}`,
            });
          }
        }
      }
      if (idx && Array.isArray(idx.inbox)) {
        for (const n of idx.inbox) {
          if (typeof n.path === "string") {
            paths.push({
              path: n.path,
              label: `inbox/${n.path.replace(/^inbox\//, "")}`,
            });
          }
        }
      }

      for (const item of paths) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = `wb-file-pill${state.memoryActiveFile?.path === item.path ? " active" : ""}`;
        chip.textContent = item.label;
        chip.addEventListener("click", () => void loadMemoryFile(item.path));
        filesRow.append(chip);
      }

      const active = state.memoryActiveFile;
      editorWrap.hidden = !active;
      if (active) {
        const isInbox = active.path.startsWith("inbox/");
        activePathEl.textContent = `${active.path} (${active.totalLines} 行)`;
        saveFileBtn.hidden = isInbox;
        fileEditor.readOnly = isInbox;
        const fileKey = `${active.path}:${active.content.length}:${active.content.slice(0, 32)}`;
        if (fileKey !== lastLoadedFileKey) {
          lastLoadedFileKey = fileKey;
          fileEditor.value = active.content;
        }
      }
    };
  }

  /* ========================= TAB 4: 3D BILLING & 180k CONTEXT ========================= */
  function buildBillingDom() {
    const pane = elements.billingPane;
    pane.innerHTML = `
      <div class="wb-meter-card">
        <div class="wb-section-head">
          <strong>今日后台任务花费熔断水位</strong>
          <span id="wb-budget-label" class="session-tag">$0.0000 / $2.00</span>
        </div>
        <div class="wb-progress-track">
          <div id="wb-budget-bar" class="wb-progress-fill" style="width: 0%"></div>
        </div>
        <div id="wb-budget-note" class="wb-muted-meta">仅熔断新后台 Worker 派发，常驻席位实时对话永不阻断。</div>
      </div>

      <div class="wb-section-head">
        <span class="wb-mini-label">三维分角色累计账单 (Usage Ledger)</span>
        <button id="wb-billing-refresh" type="button" class="wb-mini-btn">刷新账单</button>
      </div>
      <div id="wb-ledger-table-wrap" class="wb-table-wrap"></div>

      <div class="wb-section-head">
        <span class="wb-mini-label">180k 上下文冷热折叠水位解剖</span>
        <div class="wb-row-actions">
          <select id="wb-inspect-select" class="wb-select compact"></select>
          <button id="wb-inspect-btn" type="button" class="wb-mini-btn">检视</button>
        </div>
      </div>
      <div id="wb-context-inspector" class="wb-context-inspector"></div>
    `;

    const budgetLabel = pane.querySelector("#wb-budget-label");
    const budgetBar = pane.querySelector("#wb-budget-bar");
    const refreshBtn = pane.querySelector("#wb-billing-refresh");
    const ledgerWrap = pane.querySelector("#wb-ledger-table-wrap");
    const inspectSelect = pane.querySelector("#wb-inspect-select");
    const inspectBtn = pane.querySelector("#wb-inspect-btn");
    const contextBox = pane.querySelector("#wb-context-inspector");

    refreshBtn.addEventListener("click", () => void onRefreshStatus());
    inspectBtn.addEventListener("click", () => {
      if (inspectSelect.value) {
        void inspectContextTarget(inspectSelect.value);
      }
    });
    inspectSelect.addEventListener("change", () => {
      if (inspectSelect.value) {
        void inspectContextTarget(inspectSelect.value);
      }
    });

    return function syncBillingView(state) {
      const cap = state.dailyWorkerBudgetUsd > 0 ? state.dailyWorkerBudgetUsd : 2;
      const spent = state.dailyBackgroundCostUsd;
      const pct = Math.min(100, Math.round((spent / cap) * 1000) / 10);
      budgetLabel.textContent = `${formatUsd(spent)} / $${cap.toFixed(2)} (${pct}%)`;
      budgetBar.style.width = `${pct}%`;
      budgetBar.dataset.level =
        pct >= 100 ? "danger" : pct >= 75 ? "warn" : "ok";

      ledgerWrap.replaceChildren();
      const table = document.createElement("table");
      table.className = "wb-ledger-table";
      const thead = document.createElement("thead");
      thead.innerHTML = `
        <tr>
          <th>角色维度</th>
          <th>轮数</th>
          <th>输入 (缓存率)</th>
          <th>输出 / 推理</th>
          <th>估算花费</th>
        </tr>
      `;
      const tbody = document.createElement("tbody");

      let totalCost = 0;
      let totalTurns = 0;
      const rows = state.usageByRole.length > 0
        ? state.usageByRole
        : [
            {
              role: "bot",
              turnCount: 0,
              inputTokens: 0,
              cachedInputTokens: 0,
              outputTokens: 0,
              reasoningTokens: 0,
              estimatedCostUsd: 0,
            },
          ];

      for (const r of rows) {
        totalCost += r.estimatedCostUsd ?? 0;
        totalTurns += r.turnCount ?? 0;
        const hitPct =
          r.inputTokens > 0
            ? `${Math.round(((r.cachedInputTokens ?? 0) / r.inputTokens) * 100)}%`
            : "0%";
        const tr = document.createElement("tr");
        const cols = [
          roleDisplayName(r.role),
          formatInt(r.turnCount),
          `${formatInt(r.inputTokens)} (${hitPct})`,
          `${formatInt(r.outputTokens)} / ${formatInt(r.reasoningTokens)}`,
          formatUsd(r.estimatedCostUsd),
        ];
        for (const text of cols) {
          const td = document.createElement("td");
          td.textContent = text;
          tr.append(td);
        }
        tbody.append(tr);
      }

      const totalTr = document.createElement("tr");
      totalTr.className = "wb-ledger-total";
      for (const text of [
        "总计",
        formatInt(totalTurns),
        "—",
        "—",
        formatUsd(totalCost),
      ]) {
        const td = document.createElement("td");
        td.textContent = text;
        totalTr.append(td);
      }
      tbody.append(totalTr);
      table.append(thead, tbody);
      ledgerWrap.append(table);

      const prevTarget = state.contextTargetId ?? inspectSelect.value;
      inspectSelect.replaceChildren();
      const emptyOpt = document.createElement("option");
      emptyOpt.value = "";
      emptyOpt.textContent = "选择常驻 Bot 或 Job…";
      inspectSelect.append(emptyOpt);
      for (const b of state.bots) {
        const o = document.createElement("option");
        o.value = b.botId;
        o.textContent = `Bot · @${b.botId}`;
        inspectSelect.append(o);
      }
      for (const j of state.jobs.slice(0, 20)) {
        const o = document.createElement("option");
        o.value = j.jobId;
        o.textContent = `Job · ${j.jobId}`;
        inspectSelect.append(o);
      }
      if (prevTarget) inspectSelect.value = prevTarget;

      contextBox.replaceChildren();
      const report = state.contextReport;
      if (!report) {
        const hint = document.createElement("div");
        hint.className = "wb-empty-hint";
        hint.textContent =
          "选择任一活跃常驻 Bot 或后台 Job 检视 180k 上下文冷热折叠水位。";
        contextBox.append(hint);
        return;
      }

      const totals = report.totals ?? {};
      const trigger =
        report.watermark?.foldTriggerChars ?? state.foldTriggerChars ?? 180_000;
      const outbound = Number(totals.outboundChars ?? 0);
      const waterPct =
        trigger && trigger > 0
          ? Math.min(100, Math.round((outbound / trigger) * 1000) / 10)
          : 0;

      const summaryCard = document.createElement("div");
      summaryCard.className = "wb-meter-card";
      const h = document.createElement("div");
      h.className = "wb-section-head";
      const lbl = document.createElement("strong");
      lbl.textContent = `${state.contextTargetId} · 外发上下文水位`;
      const num = document.createElement("span");
      num.className = "session-tag";
      num.textContent = `${formatInt(outbound)} / ${formatInt(trigger)} 字 (${waterPct}%)`;
      h.append(lbl, num);

      const track = document.createElement("div");
      track.className = "wb-progress-track";
      const fill = document.createElement("div");
      fill.className = "wb-progress-fill";
      fill.style.width = `${waterPct}%`;
      fill.dataset.level = waterPct >= 90 ? "warn" : "ok";
      track.append(fill);

      const meta = document.createElement("div");
      meta.className = "wb-muted-meta";
      meta.textContent = `冻结顶层指令 ${formatInt(report.systemInstructionChars)} 字 · 热帧轮次 ${formatInt(totals.hotTurnCount)} · 已折叠冷轮 ${formatInt(totals.coldTurnCount)} · 节省脚手架 ${formatInt(totals.savedChars)} 字`;

      summaryCard.append(h, track, meta);
      contextBox.append(summaryCard);
    };
  }

  const syncBoard = buildBoardDom();
  const syncJobs = buildJobsDom();
  const syncMemory = buildMemoryDom();
  const syncBilling = buildBillingDom();

  store.subscribe((state, action) => {
    elements.appFrame.classList.toggle("right-collapsed", state.rightCollapsed);
    for (const btn of elements.tabButtons) {
      const active = btn.dataset.tab === state.rightTab;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    }
    elements.boardPane.hidden = state.rightTab !== "board";
    elements.jobsPane.hidden = state.rightTab !== "jobs";
    elements.memoryPane.hidden = state.rightTab !== "memory";
    elements.billingPane.hidden = state.rightTab !== "billing";

    if (
      action.type === "KERNEL_EVENT_RECEIVED" &&
      action.event.kind === "board_updated" &&
      state.rightTab === "board"
    ) {
      void loadBoard();
    }
    if (
      action.type === "KERNEL_EVENT_RECEIVED" &&
      action.event.kind === "job_lifecycle"
    ) {
      void loadJobs();
    }

    syncBoard(state.board);
    syncJobs(state);
    syncMemory(state);
    syncBilling(state);
  });

  return {
    loadBoard,
    loadJobs,
    loadJobDetail,
    loadMemoryIndex,
    inspectContextTarget,
  };
}
