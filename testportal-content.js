(function () {
  const { Fmt, TPParser } = window;
  if (!Fmt || !TPParser) return;

  let solving = false;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fire = (el, ev) => el.dispatchEvent(new Event(ev, { bubbles: true, cancelable: true }));

  async function saveCurrent(ctx) {
    const parsed = TPParser.parseCurrentQuestion(document, location.href, ctx);
    if (!parsed) return null;
    try {
      await browser.runtime.sendMessage({
        action: "UPSERT_ATTEMPT_DATA",
        ctx,
        items: [parsed.item],
        quizMap: parsed.quizMap,
        options: {}
      });
    } catch (_) {}
    return parsed;
  }

  const waitImg = (img) => img.complete ? Promise.resolve() : new Promise((res) => {
    let done = false;
    const fin = () => { if (!done) { done = true; img.removeEventListener("load", fin); img.removeEventListener("error", fin); res(); } };
    img.addEventListener("load", fin);
    img.addEventListener("error", fin);
    setTimeout(fin, 1500);
  });

  async function extractImages() {
    const scope = document.querySelector("#questionForm") || document.body;
    const imgs = Array.from(scope.querySelectorAll("img")).filter((img) => {
      const s = (img.currentSrc || img.src || "").toLowerCase();
      return s && !s.includes("testportal-logo") && !s.includes("icon");
    }).slice(0, 3);

    const out = [];
    for (const img of imgs) {
      try {
        await waitImg(img);
        let w = img.naturalWidth || img.width || 0;
        let h = img.naturalHeight || img.height || 0;
        if (w < 24 || h < 24) continue;
        if (w > 1200 || h > 1200) {
          const r = Math.min(1200 / w, 1200 / h);
          w = Math.round(w * r); h = Math.round(h * r);
        }
        const cv = document.createElement("canvas");
        cv.width = w; cv.height = h;
        const c2d = cv.getContext("2d");
        c2d.fillStyle = "#ffffff";
        c2d.fillRect(0, 0, w, h);
        c2d.drawImage(img, 0, 0, w, h);
        const data = cv.toDataURL("image/png").split(",")[1];
        if (data) out.push({ mimeType: "image/png", data });
      } catch (_) {}
    }
    return out;
  }

  const hasAnswer = (item) =>
    item.type === "choice" ? (item.answers || []).some((a) => a.checked)
    : item.type === "text" ? (item.answers || []).some((a) => a.text?.trim())
    : item.type === "gapselect" ? (item.gapSelects || []).some((g) => Boolean(g.selected))
    : false;

  function setInputChecked(inp, shouldCheck) {
    if (!inp || inp.disabled || inp.readOnly || inp.checked === shouldCheck) return;
    if (inp.type === "radio" && !shouldCheck) return;
    inp.click();
    if (inp.checked !== shouldCheck) {
      inp.checked = shouldCheck;
      fire(inp, "input");
      fire(inp, "change");
    }
  }

  function setTextValue(el, val) {
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, val);
    else el.value = val;
    fire(el, "focus");
    fire(el, "input");
    fire(el, "change");

    // Aktualizacja wizualna Material Design Components na Testportalu
    const wrap = el.closest(".mdc-text-field");
    if (wrap) {
      wrap.classList.add("mdc-text-field--label-floating");
      wrap.querySelector(".mdc-floating-label")?.classList.add("mdc-floating-label--float-above");
    }
  }

  function applyAnswer(item, res) {
    if (!res || typeof res !== "object") return false;
    const form = document.querySelector("#questionForm") || document.body;

    if (item.type === "choice") {
      const { inputs } = TPParser.getChoiceControls(form);
      const idxs = (Array.isArray(res.selectedIndices) ? res.selectedIndices : [])
        .map((n) => parseInt(n, 10))
        .filter((n) => !Number.isNaN(n) && n >= 0 && n < inputs.length);
      if (!idxs.length) return false;

      if (item.selectionMode === "single") {
        setInputChecked(inputs[idxs[0]], true);
        return true;
      }
      const wanted = new Set(idxs);
      inputs.forEach((inp, i) => setInputChecked(inp, wanted.has(i)));
      return true;
    }

    if (item.type === "text") {
      const val = res.textAnswer != null ? String(res.textAnswer).trim() : "";
      if (!val) return false;
      const fields = Array.from(
        form.querySelectorAll('textarea:not([disabled]), input[type="text"]:not([disabled]), input[type="number"]:not([disabled]), .mdc-text-field__input:not([disabled])')
      ).filter(TPParser.isVisible);
      if (!fields.length) return false;
      setTextValue(fields[0], val);
      return true;
    }

    if (item.type === "gapselect" && Array.isArray(res.gaps)) {
      const selects = Array.from(form.querySelectorAll("select:not([disabled])")).filter(TPParser.isVisible);
      let changed = false;
      res.gaps.forEach((g) => {
        const sel = selects[g.gapIndex];
        if (!sel || sel.disabled) return;
        const w = TPParser.cleanText(String(g.optionText || "")).toLowerCase();
        const idx = Array.from(sel.options).findIndex((o) => o.value !== "" && TPParser.cleanText(o.textContent).toLowerCase() === w);
        if (idx >= 0) {
          sel.selectedIndex = idx;
          fire(sel, "change");
          changed = true;
        }
      });
      return changed;
    }

    return false;
  }

  async function solveCurrent(ctx, parsed, force = false) {
    if (!parsed || solving) return { solved: 0 };
    solving = true;
    try {
      const s = Fmt.mergeSettings((await browser.storage.local.get({ settings: Fmt.DEFAULT_SETTINGS })).settings);
      if (!s.geminiMasterEnabled || (!s.autoSolveEnabled && !force) || !s.geminiApiKey.trim()) return { solved: 0 };
      if (!force && !s.overwriteExistingAnswers && hasAnswer(parsed.item)) return { solved: 0 };

      let wrongSet = new Set();
      try {
        const pr = await browser.runtime.sendMessage({
          action: "GET_OR_CREATE_GRADE_PLAN",
          attemptId: ctx.attemptId,
          questionNumbers: parsed.quizMap.questionNumbers,
          forceRegenerate: force
        });
        if (pr?.ok && pr.gradePlan?.wrongQuestionNumbers) {
          wrongSet = new Set(pr.gradePlan.wrongQuestionNumbers.map(String));
        }
      } catch (_) {}

      const images = s.sendImagesToGemini ? await extractImages() : [];
      const shouldMakeMistake = Boolean(parsed.item.number && wrongSet.has(String(parsed.item.number)));

      const resp = await browser.runtime.sendMessage({
        action: "SOLVE_QUESTION_GEMINI",
        question: parsed.item,
        images,
        shouldMakeMistake
      });

      if (resp?.ok && resp.result) {
        if (s.solveDelayMs > 0) await sleep(s.solveDelayMs);
        if (applyAnswer(parsed.item, resp.result)) {
          await saveCurrent(ctx);
          return { solved: 1 };
        }
      }
      return { solved: 0 };
    } finally {
      solving = false;
    }
  }

  function finishAttempt(attemptId) {
    if (!attemptId) return;
    browser.runtime.sendMessage({
      action: "AUTO_EXPORT_ATTEMPT",
      attemptId,
      phase: "finish_answers",
      force: false
    }).catch(() => {});
  }

  function bindQuestionEvents(ctx) {
    const form = document.querySelector("#questionForm") || document;
    let timer = null;
    const sched = () => { clearTimeout(timer); timer = setTimeout(() => saveCurrent(ctx), 120); };

    form.addEventListener("change", sched, true);
    form.addEventListener("input", sched, true);

    document.addEventListener("click", (e) => {
      // Testportal używa <a class="mdc-button" onclick="... return submitForm('questionForm')">
      const btn = e.target?.closest(".test_button_box a.mdc-button, #confirmFinishPopup_rightBtn, button[type='submit'], input[type='submit']");
      if (!btn) return;
      saveCurrent(ctx);
      if (btn.id === "confirmFinishPopup_rightBtn") {
        finishAttempt(ctx.attemptId);
      } else {
        const p = TPParser.parseCurrentQuestion(document, location.href, ctx);
        if (p && p.quizMap.totalQuestions > 0 && parseInt(p.item.number, 10) >= p.quizMap.totalQuestions) {
          finishAttempt(ctx.attemptId);
        }
      }
    }, true);

    window.addEventListener("pagehide", () => saveCurrent(ctx));

    window.addEventListener("keydown", (e) => {
      if (!e.altKey || !e.shiftKey) return;
      if (e.code === "KeyG") {
        e.preventDefault();
        const cur = TPParser.parseCurrentQuestion(document, location.href, ctx);
        if (cur) solveCurrent(ctx, cur, true);
      } else if (e.code === "KeyC") {
        e.preventDefault();
        const cur = TPParser.parseCurrentQuestion(document, location.href, ctx);
        if (cur) {
          browser.runtime.sendMessage({
            action: "COPY_TO_CLIPBOARD",
            text: Fmt.formatSingle(cur.item, "clean_all", {})
          });
        }
      }
    }, true);
  }

  // Inicjalizacja dla wykrytego typu strony Testportalu
  const ctx = TPParser.getContext(document, location.href, false);

  if (ctx.isStart) {
    // Rozpoczęcie nowego testu -> wygeneruj świeże ID podejścia w sessionStorage
    TPParser.getContext(document, location.href, true);
  } else if (ctx.isResult) {
    finishAttempt(ctx.attemptId);
  } else if (ctx.isQuestion) {
    saveCurrent(ctx).then((parsed) => {
      bindQuestionEvents(ctx);
      if (parsed) solveCurrent(ctx, parsed, false);
    });
  }

  browser.runtime.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.action === "GET_CONTEXT") {
      return Promise.resolve(TPParser.getContext(document, location.href, false));
    }
    if (msg.action === "RESCRAPE" && ctx.isQuestion) {
      return saveCurrent(ctx).then((p) => ({ count: p ? 1 : 0, attemptId: ctx.attemptId }));
    }
  });
})();
