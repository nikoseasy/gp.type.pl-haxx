(function () {
  const { Fmt, Parser } = window;
  let solving = false;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fire = (el, ev) => el.dispatchEvent(new Event(ev, { bubbles: true, cancelable: true }));

  async function saveItems(ctx, items, quizMap, options = {}) {
    try {
      const r = await browser.runtime.sendMessage({ action: "UPSERT_ATTEMPT_DATA", ctx, items, quizMap, options });
      return { ctx, count: r?.count || 0 };
    } catch (_) { return { ctx, count: 0 }; }
  }

  async function savePage() {
    const { ctx, items } = Parser.parseDoc(document, location.href);
    const quizMap = Parser.parseQuizMap(document, location.href);
    if (!items.length && !ctx.isSummary) return { ctx, count: 0, quizMap };
    const r = await saveItems(ctx, items, quizMap);
    return { ...r, quizMap };
  }

  async function ripMissingPages(ctx, quizMap) {
    const { attempts } = await browser.storage.local.get({ attempts: {} });
    const existing = new Set(Object.values(attempts[ctx.attemptId]?.questions || {}).map((q) => String(q.number)));
    const missing = (quizMap.questionNumbers || []).filter((n) => !existing.has(String(n)));
    if (!missing.length) return;

    const urlMap = new Map();
    missing.forEach((n) => {
      const href = quizMap.pageUrlsByNumber[n];
      if (!href) return;
      const idx = Parser.getPageIndex(href);
      if (ctx.isAttempt && idx === ctx.pageIndex) return;
      urlMap.set(idx, href);
    });

    const urls = Array.from(urlMap.values());
    const dp = new DOMParser();
    for (let i = 0; i < urls.length; i++) {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 15000);
        const resp = await fetch(urls[i], { credentials: "same-origin", signal: ctrl.signal });
        clearTimeout(t);
        if (resp.ok) {
          const doc = dp.parseFromString(await resp.text(), "text/html");
          const p = Parser.parseDoc(doc, urls[i]);
          if (p.items.length) {
            await saveItems({ ...ctx, page: p.ctx.page }, p.items, Parser.parseQuizMap(doc, urls[i]), { onlyIfMissing: true });
          }
        }
      } catch (_) {}
      if (i < urls.length - 1) await sleep(200);
    }
  }

  const waitImg = (img) => img.complete ? Promise.resolve() : new Promise((res) => {
    let d = false;
    const done = () => { if (!d) { d = true; img.removeEventListener("load", done); img.removeEventListener("error", done); res(); } };
    img.addEventListener("load", done); img.addEventListener("error", done);
    setTimeout(done, 1500);
  });

  async function extractImages(block) {
    const imgs = Array.from(block.querySelectorAll(".content .qtext img,.content .answer img"))
      .filter((i) => !i.classList.contains("icon") && !i.classList.contains("questionflagimage")).slice(0, 3);
    const out = [];
    for (const img of imgs) {
      try {
        await waitImg(img);
        let w = img.naturalWidth || img.width || 0, h = img.naturalHeight || img.height || 0;
        if (w < 24 || h < 24) continue;
        if (w > 1024 || h > 1024) { const r = Math.min(1024 / w, 1024 / h); w = Math.round(w * r); h = Math.round(h * r); }
        const cv = document.createElement("canvas");
        cv.width = w; cv.height = h;
        cv.getContext("2d").drawImage(img, 0, 0, w, h);
        const data = cv.toDataURL("image/png").split(",")[1];
        if (data) out.push({ mimeType: "image/png", data });
      } catch (_) {}
    }
    return out;
  }

  const hasAnswer = (p) =>
    p.type === "choice" ? (p.answers || []).some((a) => a.checked)
    : p.type === "text" ? (p.answers || []).some((a) => a.text?.trim())
    : p.type === "match" ? (p.matchRows || []).some((r) => Boolean(r.selected))
    : p.type === "gapselect" ? (p.gapSelects || []).some((g) => Boolean(g.selected)) : false;

  function setChecked(inp, val) {
    if (!inp || inp.disabled || inp.readOnly || inp.checked === val) return;
    if (inp.type === "radio" && !val) return;
    inp.checked = val;
    fire(inp, "input");
    fire(inp, "change");
  }

  function applyAnswer(block, parsed, res) {
    if (!res || typeof res !== "object") return false;

    if (parsed.type === "choice") {
      const inputs = Parser.getChoiceRows(block.querySelector(".content .answer"))
        .map((r) => r.querySelector(Parser.CHOICE_SEL)).filter(Boolean);
      const idxs = (Array.isArray(res.selectedIndices) ? res.selectedIndices : [])
        .map((n) => parseInt(n, 10)).filter((n) => !Number.isNaN(n) && n >= 0 && n < inputs.length);
      if (!idxs.length) return false;
      if (parsed.selectionMode === "single") {
        setChecked(inputs[idxs[0]], true);
        return true;
      }
      const set = new Set(idxs);
      inputs.forEach((inp, i) => setChecked(inp, set.has(i)));
      return true;
    }

    if (parsed.type === "text") {
      const val = res.textAnswer != null ? String(res.textAnswer).trim() : "";
      if (!val) return false;
      const inp = block.querySelector('.content .answer textarea,.content .answer input[type="text"],.content .answer input[type="number"]');
      const ed = block.querySelector(".content .answer [contenteditable='true']");
      if (inp && !inp.disabled && !inp.readOnly) { inp.value = val; fire(inp, "input"); fire(inp, "change"); return true; }
      if (ed) { ed.textContent = val; fire(ed, "input"); return true; }
      return false;
    }

    const applySelect = (select, wantedText) => {
      if (!select || select.disabled) return false;
      const w = Parser.cleanText(String(wantedText || "")).toLowerCase();
      const idx = Array.from(select.options).findIndex((o) => o.value && o.value !== "0" && Parser.cleanText(o.textContent).toLowerCase() === w);
      if (idx < 0) return false;
      select.selectedIndex = idx;
      fire(select, "change");
      return true;
    };

    if (parsed.type === "match" && Array.isArray(res.matches)) {
      const rows = block.querySelectorAll(".content .answer tr");
      let ok = false;
      res.matches.forEach((m) => { if (applySelect(rows[m.rowIndex]?.querySelector("select"), m.optionText)) ok = true; });
      return ok;
    }
    if (parsed.type === "gapselect" && Array.isArray(res.gaps)) {
      const sels = block.querySelectorAll(".qtext select");
      let ok = false;
      res.gaps.forEach((g) => { if (applySelect(sels[g.gapIndex], g.optionText)) ok = true; });
      return ok;
    }
    return false;
  }

  async function solvePage(ctx, quizMap, force = false) {
    if (!ctx.isAttempt || solving) return { solved: 0 };
    solving = true;
    try {
      const s = Fmt.mergeSettings((await browser.storage.local.get({ settings: Fmt.DEFAULT_SETTINGS })).settings);
      if (!s.geminiMasterEnabled || (!s.autoSolveEnabled && !force) || !s.geminiApiKey.trim()) return { solved: 0 };

      const blocks = Array.from(document.querySelectorAll(".que"));
      if (!blocks.length) return { solved: 0 };

      const pageNums = blocks.map((b) => Parser.cleanText(b.querySelector(".info .qno")?.textContent)).filter(Boolean);
      const allNums = quizMap?.questionNumbers?.length ? quizMap.questionNumbers : pageNums;

      let wrongSet = new Set();
      try {
        const pr = await browser.runtime.sendMessage({ action: "GET_OR_CREATE_GRADE_PLAN", attemptId: ctx.attemptId, questionNumbers: allNums, forceRegenerate: force });
        if (pr?.ok && pr.gradePlan?.wrongQuestionNumbers) wrongSet = new Set(pr.gradePlan.wrongQuestionNumbers.map(String));
      } catch (_) {}

      let solved = 0;
      for (const block of blocks) {
        const live = Fmt.mergeSettings((await browser.storage.local.get({ settings: Fmt.DEFAULT_SETTINGS })).settings);
        if (!live.geminiMasterEnabled) break;

        const parsed = Parser.parseBlock(block, ctx, location.href);
        if (!parsed || parsed.type === "ddwtos") continue;
        if (!force && !live.overwriteExistingAnswers && hasAnswer(parsed)) continue;

        const images = live.sendImagesToGemini ? await extractImages(block) : [];
        const resp = await browser.runtime.sendMessage({
          action: "SOLVE_QUESTION_GEMINI", question: parsed, images,
          shouldMakeMistake: Boolean(parsed.number && wrongSet.has(String(parsed.number)))
        });
        if (resp?.disabled) break;
        if (resp?.ok && resp.result && applyAnswer(block, parsed, resp.result)) solved++;
        if (live.solveDelayMs > 0) await sleep(live.solveDelayMs);
      }
      if (solved > 0) await savePage();
      return { solved };
    } finally { solving = false; }
  }

  function setupFinish(ctx) {
    let sent = false;
    const triggerFinish = () => {
      if (sent) return;
      sent = true;
      browser.storage.local.set({ pendingFinishExport: { attemptId: ctx.attemptId, cmid: ctx.cmid, createdAt: Date.now() } });
      browser.runtime.sendMessage({ action: "AUTO_EXPORT_ATTEMPT", attemptId: ctx.attemptId, phase: "finish_answers", force: false });
    };

    if (ctx.isSummary) {
      let modalOpen = false;
      document.addEventListener("click", (e) => {
        if (e.target.closest('.btn-finishattempt button,form#frm-finishattempt button[type="submit"],form#frm-finishattempt input[type="submit"]')) {
          modalOpen = true;
          browser.storage.local.set({ pendingFinishExport: { attemptId: ctx.attemptId, cmid: ctx.cmid, createdAt: Date.now() } });
        } else if (e.target.closest('.modal [data-action="save"],.moodle-dialogue [data-action="save"]') && (modalOpen || document.querySelector("form#frm-finishattempt"))) {
          triggerFinish();
        }
      }, true);
      document.addEventListener("submit", (e) => {
        if (e.target?.id === "frm-finishattempt" || e.target?.action?.includes("processattempt.php")) triggerFinish();
      }, true);
    }

    const timerEl = document.querySelector("#quiz-time-left");
    if (timerEl) {
      const obs = new MutationObserver(() => {
        if (String(document.querySelector('input[name="timeup"]')?.value) === "1") {
          savePage().then(triggerFinish);
          obs.disconnect();
        }
      });
      obs.observe(timerEl, { childList: true, characterData: true, subtree: true });
    }

    if (ctx.isReview) savePage().then(triggerFinish);
    if (ctx.isView) {
      browser.storage.local.get({ pendingFinishExport: null }).then(({ pendingFinishExport: p }) => {
        if (p?.attemptId && Date.now() - (p.createdAt || 0) < 300000 && (!ctx.cmid || !p.cmid || ctx.cmid === p.cmid)) {
          browser.runtime.sendMessage({ action: "AUTO_EXPORT_ATTEMPT", attemptId: p.attemptId, phase: "finish_answers", force: false });
        }
      });
    }
  }

  let inputTimer = null;
  document.addEventListener("change", (e) => { if (e.target?.closest(".que")) savePage(); });
  document.addEventListener("input", (e) => {
    if (e.target?.closest(".que")) { clearTimeout(inputTimer); inputTimer = setTimeout(savePage, 150); }
  });
  document.addEventListener("click", (e) => {
    if (e.target?.closest(".submitbtns input,.submitbtns button,.qnbutton,a.endtestlink,input[name='next'],input[name='previous']") && document.querySelector(".que")) {
      savePage();
    }
  }, true);
  window.addEventListener("pagehide", () => { if (document.querySelector(".que")) savePage(); });

  window.addEventListener("keydown", (e) => {
    if (!e.altKey || !e.shiftKey) return;
    if (e.code === "KeyG") {
      e.preventDefault();
      solvePage(Parser.getContext(document, location.href), Parser.parseQuizMap(document, location.href), true);
    } else if (e.code === "KeyC") {
      e.preventDefault();
      const { items } = Parser.parseDoc(document, location.href);
      if (items.length) {
        const m = {}; items.forEach((it) => (m[it.key] = it));
        browser.runtime.sendMessage({ action: "COPY_TO_CLIPBOARD", text: Fmt.formatQuiz(m, "clean_all", {}) });
      }
    }
  }, true);

  const ctx = Parser.getContext(document, location.href);
  if (ctx.isAttempt) {
    savePage().then(async ({ quizMap }) => {
      const s = Fmt.mergeSettings((await browser.storage.local.get({ settings: Fmt.DEFAULT_SETTINGS })).settings);
      const sp = s.geminiMasterEnabled ? solvePage(ctx, quizMap, false) : Promise.resolve();
      if (s.autoRipAllPagesOnStart) await ripMissingPages(ctx, quizMap);
      if (s.autoDownloadQuestionsOnStart) {
        await browser.runtime.sendMessage({ action: "AUTO_EXPORT_ATTEMPT", attemptId: ctx.attemptId, phase: "start_questions", force: false });
      }
      await sp;
    });
  } else if (ctx.isSummary) {
    const qm = Parser.parseQuizMap(document, location.href);
    saveItems(ctx, [], qm).then(() => ripMissingPages(ctx, qm));
  } else if (ctx.isReview) {
    savePage();
  }
  setupFinish(ctx);

  browser.runtime.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.action === "GET_CONTEXT") return Promise.resolve(Parser.getContext(document, location.href));
    if (msg.action === "RESCRAPE") return savePage().then((r) => ({ count: r.count, attemptId: r.ctx.attemptId }));
  });
})();
