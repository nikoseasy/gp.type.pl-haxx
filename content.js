(function () {
  // 100% niewidoczne na stronie — brak wstrzykiwania jakichkolwiek elementów do DOM
  const Fmt = window.MoodleRipperFormatter;
  const Parser = window.MoodleRipperParser;

  let isSolvingPage = false;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function saveItemsToStorage(ctx, items, quizMap, options = {}) {
    try {
      const res = await browser.runtime.sendMessage({
        action: "UPSERT_ATTEMPT_DATA",
        ctx,
        items: items || [],
        quizMap: quizMap || null,
        options
      });
      return {
        ctx,
        count: (res && res.count) || 0
      };
    } catch (_) {
      return { ctx, count: 0 };
    }
  }

  async function saveCurrentPage() {
    const { ctx, items } = Parser.parseQuestionsFromDoc(document, window.location.href);
    const quizMap = Parser.parseQuizMapFromDoc(document, window.location.href);
    if (!items.length && !ctx.isSummaryPage) {
      return { ctx, count: 0, quizMap };
    }
    const res = await saveItemsToStorage(ctx, items, quizMap);
    return { ...res, quizMap };
  }

  async function fetchPageWithTimeout(url, timeoutMs = 15000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { credentials: "same-origin", signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function autoRipMissingPages(ctx, quizMap) {
    const storage = await browser.storage.local.get({ attempts: {} });
    const attempt = (storage.attempts || {})[ctx.attemptId];
    const existingQuestions = attempt ? attempt.questions || {} : {};
    const existingNums = new Set(Object.values(existingQuestions).map((q) => String(q.number)));

    const missingNums = (quizMap.questionNumbers || []).filter((n) => !existingNums.has(String(n)));
    if (!missingNums.length) return 0;

    const urlsMap = new Map();
    missingNums.forEach((num) => {
      const href = quizMap.pageUrlsByNumber[num];
      if (!href) return;
      const pIdx = Parser.getPageIndexFromUrl(href);
      if (ctx.isAttemptPage && pIdx === ctx.pageIndex) return;
      urlsMap.set(pIdx, href);
    });

    const urls = Array.from(urlsMap.values());
    if (!urls.length) return 0;

    let fetchedCount = 0;
    const domParser = new DOMParser();

    for (let i = 0; i < urls.length; i++) {
      const url = urls[i];
      try {
        const resp = await fetchPageWithTimeout(url, 15000);
        if (resp.ok) {
          const html = await resp.text();
          const doc = domParser.parseFromString(html, "text/html");
          const parsed = Parser.parseQuestionsFromDoc(doc, url);
          if (parsed.items.length) {
            const subMap = Parser.parseQuizMapFromDoc(doc, url);
            await saveItemsToStorage(
              { ...ctx, page: parsed.ctx.page },
              parsed.items,
              subMap,
              { onlyIfMissing: true }
            );
            fetchedCount += parsed.items.length;
          }
        }
      } catch (_) {}

      if (i < urls.length - 1) {
        await sleep(200);
      }
    }

    return fetchedCount;
  }

  /* ======================== AUTOMATYCZNE ODPOWIADANIE Z GEMINI ======================== */

  function waitForImageReady(img, maxWaitMs = 1500) {
    if (img.complete) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        img.removeEventListener("load", finish);
        img.removeEventListener("error", finish);
        resolve();
      };
      img.addEventListener("load", finish);
      img.addEventListener("error", finish);
      setTimeout(finish, maxWaitMs);
    });
  }

  async function extractImagesAsBase64(block) {
    const rawImgs = Array.from(block.querySelectorAll(".content .qtext img, .content .answer img")).filter(
      (img) => !img.classList.contains("icon") && !img.classList.contains("questionflagimage")
    );

    const results = [];
    for (const img of rawImgs.slice(0, 3)) {
      try {
        await waitForImageReady(img, 1500);
        let w = img.naturalWidth || img.width || 0;
        let h = img.naturalHeight || img.height || 0;
        if (w < 24 || h < 24) continue;

        const maxDim = 1024;
        if (w > maxDim || h > maxDim) {
          const ratio = Math.min(maxDim / w, maxDim / h);
          w = Math.round(w * ratio);
          h = Math.round(h * ratio);
        }

        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const c2d = canvas.getContext("2d");
        c2d.drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL("image/png");
        const base64 = dataUrl.split(",")[1];
        if (base64) {
          results.push({ mimeType: "image/png", data: base64 });
        }
      } catch (_) {}
    }
    return results;
  }

  function hasExistingAnswer(parsed) {
    if (parsed.type === "choice") {
      return (parsed.answers || []).some((a) => a.checked);
    }
    if (parsed.type === "text") {
      return (parsed.answers || []).some((a) => a.text && a.text.trim().length > 0);
    }
    if (parsed.type === "match") {
      return (parsed.matchRows || []).some((r) => Boolean(r.selected));
    }
    if (parsed.type === "gapselect") {
      return (parsed.gapSelects || []).some((g) => Boolean(g.selected));
    }
    return false;
  }

  function setNativeChecked(input, shouldBeChecked) {
    if (!input || input.disabled || input.readOnly) return;
    if (input.checked === shouldBeChecked) return;

    if (input.type === "radio") {
      if (shouldBeChecked) {
        input.checked = true;
        input.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
        input.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
      }
    } else if (input.type === "checkbox") {
      input.checked = shouldBeChecked;
      input.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
      input.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
    }
  }

  function applyGeminiAnswerToBlock(block, parsed, geminiResult) {
    if (!geminiResult || typeof geminiResult !== "object") return false;

    if (parsed.type === "choice") {
      const answerContainer = block.querySelector(".content .answer");
      if (!answerContainer) return false;

      const choiceInputs = answerContainer.querySelectorAll('input[type="radio"], input[type="checkbox"]');
      const directRows = Array.from(answerContainer.children).filter(
        (el) => el.querySelector && el.querySelector('input[type="radio"], input[type="checkbox"]')
      );
      const targetRows =
        directRows.length > 0
          ? directRows
          : Array.from(choiceInputs).map((inp) => inp.closest("div, p, li") || inp.parentElement);

      const inputsList = targetRows
        .map((row) => row && row.querySelector('input[type="radio"], input[type="checkbox"]'))
        .filter(Boolean);

      let indices = [];
      if (Array.isArray(geminiResult.selectedIndices)) {
        indices = geminiResult.selectedIndices
          .map((n) => parseInt(n, 10))
          .filter((n) => !Number.isNaN(n) && n >= 0 && n < inputsList.length);
      } else if (Array.isArray(geminiResult.selectedLetters)) {
        const wanted = geminiResult.selectedLetters.map((l) =>
          String(l).trim().toLowerCase().replace(/[^a-z0-9]/g, "")
        );
        (parsed.answers || []).forEach((a, idx) => {
          const cleanL = (a.letter || "").toLowerCase().replace(/[^a-z0-9]/g, "");
          if (wanted.includes(cleanL)) indices.push(idx);
        });
      }

      if (!indices.length) return false;

      if (parsed.selectionMode === "single") {
        const targetInput = inputsList[indices[0]];
        if (targetInput) {
          setNativeChecked(targetInput, true);
          return true;
        }
      } else {
        const idxSet = new Set(indices);
        inputsList.forEach((inp, idx) => {
          setNativeChecked(inp, idxSet.has(idx));
        });
        return true;
      }
      return false;
    }

    if (parsed.type === "text") {
      const textVal = geminiResult.textAnswer != null ? String(geminiResult.textAnswer).trim() : "";
      if (!textVal) return false;

      const editable = block.querySelector(".content .answer [contenteditable='true']");
      const inputEl = block.querySelector(
        '.content .answer input[type="text"], .content .answer input[type="number"], .content .answer textarea'
      );

      if (inputEl && !inputEl.disabled && !inputEl.readOnly) {
        inputEl.value = textVal;
        inputEl.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
        inputEl.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
        return true;
      }
      if (editable) {
        editable.textContent = textVal;
        editable.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
        return true;
      }
      return false;
    }

    if (parsed.type === "match" && Array.isArray(geminiResult.matches)) {
      const rows = block.querySelectorAll(".content .answer tr");
      let changed = false;
      geminiResult.matches.forEach((m) => {
        const tr = rows[m.rowIndex];
        if (!tr) return;
        const select = tr.querySelector("select");
        if (!select || select.disabled) return;
        const wanted = Parser.cleanText(String(m.optionText || "")).toLowerCase();
        const optIdx = Array.from(select.options).findIndex(
          (o) => Parser.cleanText(o.textContent).toLowerCase() === wanted
        );
        if (optIdx > 0) {
          select.selectedIndex = optIdx;
          select.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
          changed = true;
        }
      });
      return changed;
    }

    if (parsed.type === "gapselect" && Array.isArray(geminiResult.gaps)) {
      const selects = block.querySelectorAll(".qtext select");
      let changed = false;
      geminiResult.gaps.forEach((g) => {
        const select = selects[g.gapIndex];
        if (!select || select.disabled) return;
        const wanted = Parser.cleanText(String(g.optionText || "")).toLowerCase();
        const optIdx = Array.from(select.options).findIndex(
          (o) => Parser.cleanText(o.textContent).toLowerCase() === wanted
        );
        if (optIdx > 0) {
          select.selectedIndex = optIdx;
          select.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
          changed = true;
        }
      });
      return changed;
    }

    return false;
  }

  async function autoSolveCurrentPage(ctx, quizMap, forceOverwrite = false) {
    if (!ctx.isAttemptPage || isSolvingPage) return { solved: 0 };
    isSolvingPage = true;

    try {
      const storage = await browser.storage.local.get({ settings: Fmt.DEFAULT_SETTINGS });
      const settings = Fmt.mergeSettings(storage.settings);

      if (!settings.geminiMasterEnabled) return { solved: 0, disabled: true };
      if (!settings.autoSolveEnabled && !forceOverwrite) return { solved: 0 };
      if (!settings.geminiApiKey || !settings.geminiApiKey.trim()) return { solved: 0 };

      const blocks = Array.from(document.querySelectorAll(".que"));
      if (!blocks.length) return { solved: 0 };

      const pageNums = blocks
        .map((b) => {
          const el = b.querySelector(".info .qno");
          return el ? Parser.cleanText(el.textContent) : "";
        })
        .filter(Boolean);

      const allKnownNumbers =
        quizMap && Array.isArray(quizMap.questionNumbers) && quizMap.questionNumbers.length > 0
          ? quizMap.questionNumbers
          : pageNums;

      // Pobierz lub wylosuj plan błędów dla wybranej oceny (trwały w obrębie całego podejścia)
      let wrongSet = new Set();
      try {
        const planRes = await browser.runtime.sendMessage({
          action: "GET_OR_CREATE_GRADE_PLAN",
          attemptId: ctx.attemptId,
          questionNumbers: allKnownNumbers,
          forceRegenerate: Boolean(forceOverwrite)
        });
        if (planRes && planRes.ok && planRes.gradePlan && Array.isArray(planRes.gradePlan.wrongQuestionNumbers)) {
          wrongSet = new Set(planRes.gradePlan.wrongQuestionNumbers.map((n) => String(n)));
        }
      } catch (_) {}

      let solvedCount = 0;

      for (const block of blocks) {
        const liveStore = await browser.storage.local.get({ settings: Fmt.DEFAULT_SETTINGS });
        const liveSettings = Fmt.mergeSettings(liveStore.settings);
        if (!liveSettings.geminiMasterEnabled) break;

        const parsed = Parser.parseQuestionBlock(block, ctx, window.location.href);
        if (!parsed) continue;
        if (parsed.type === "ddwtos") continue;

        if (!forceOverwrite && !liveSettings.overwriteExistingAnswers && hasExistingAnswer(parsed)) {
          continue;
        }

        const shouldMakeMistake = Boolean(parsed.number && wrongSet.has(String(parsed.number)));
        const images = liveSettings.sendImagesToGemini ? await extractImagesAsBase64(block) : [];

        const response = await browser.runtime.sendMessage({
          action: "SOLVE_QUESTION_GEMINI",
          question: parsed,
          images,
          shouldMakeMistake
        });

        if (response && response.disabled) break;

        if (response && response.ok && response.result) {
          const applied = applyGeminiAnswerToBlock(block, parsed, response.result);
          if (applied) {
            solvedCount++;
          }
        }

        const delay = Math.max(0, parseInt(liveSettings.solveDelayMs, 10) || 0);
        if (delay > 0) {
          await sleep(delay);
        }
      }

      if (solvedCount > 0) {
        await saveCurrentPage();
      }

      return { solved: solvedCount };
    } finally {
      isSolvingPage = false;
    }
  }

  /* ======================== AUTOMATYCZNY START I KONIEC ======================== */

  async function runAutomaticStartPipeline(ctx, quizMap) {
    const storage = await browser.storage.local.get({ settings: Fmt.DEFAULT_SETTINGS });
    const settings = Fmt.mergeSettings(storage.settings);

    const solvePromise = settings.geminiMasterEnabled
      ? autoSolveCurrentPage(ctx, quizMap, false)
      : Promise.resolve({ solved: 0, disabled: true });

    if (settings.autoRipAllPagesOnStart) {
      await autoRipMissingPages(ctx, quizMap);
    }

    if (settings.autoDownloadQuestionsOnStart) {
      await browser.runtime.sendMessage({
        action: "AUTO_EXPORT_ATTEMPT",
        attemptId: ctx.attemptId,
        phase: "start_questions",
        force: false
      });
    }

    await solvePromise;
  }

  function setupFinishDetection(ctx) {
    let triggered = false;

    function fireFinishExport() {
      if (triggered) return;
      triggered = true;

      browser.storage.local.set({
        pendingFinishExport: {
          attemptId: ctx.attemptId,
          cmid: ctx.cmid,
          createdAt: Date.now()
        }
      });

      browser.runtime.sendMessage({
        action: "AUTO_EXPORT_ATTEMPT",
        attemptId: ctx.attemptId,
        phase: "finish_answers",
        force: false
      });
    }

    if (ctx.isSummaryPage) {
      let finishModalOpened = false;

      document.addEventListener(
        "click",
        (e) => {
          const finishTrigger = e.target.closest(
            '.btn-finishattempt button, form#frm-finishattempt button[type="submit"], form#frm-finishattempt input[type="submit"]'
          );
          if (finishTrigger) {
            finishModalOpened = true;
            browser.storage.local.set({
              pendingFinishExport: {
                attemptId: ctx.attemptId,
                cmid: ctx.cmid,
                createdAt: Date.now()
              }
            });
            return;
          }

          const modalSaveBtn = e.target.closest('.modal [data-action="save"], .moodle-dialogue [data-action="save"]');
          if (modalSaveBtn && (finishModalOpened || document.querySelector("form#frm-finishattempt"))) {
            fireFinishExport();
          }
        },
        true
      );

      document.addEventListener(
        "submit",
        (e) => {
          const form = e.target;
          if (
            form &&
            (form.id === "frm-finishattempt" ||
              (form.action && form.action.includes("processattempt.php")))
          ) {
            fireFinishExport();
          }
        },
        true
      );
    }

    const timerLeftEl = document.querySelector("#quiz-time-left");
    if (timerLeftEl) {
      const obs = new MutationObserver(() => {
        const timeupInput = document.querySelector('input[name="timeup"]');
        if (timeupInput && String(timeupInput.value) === "1") {
          saveCurrentPage().then(() => fireFinishExport());
          obs.disconnect();
        }
      });
      obs.observe(timerLeftEl, { childList: true, characterData: true, subtree: true });
    }

    if (ctx.isReviewPage) {
      saveCurrentPage().then(() => fireFinishExport());
    }

    if (ctx.isViewPage) {
      browser.storage.local.get({ pendingFinishExport: null }).then(({ pendingFinishExport }) => {
        if (!pendingFinishExport || !pendingFinishExport.attemptId) return;
        const isFresh = Date.now() - (pendingFinishExport.createdAt || 0) < 5 * 60 * 1000;
        const sameQuiz = !ctx.cmid || !pendingFinishExport.cmid || ctx.cmid === pendingFinishExport.cmid;
        if (isFresh && sameQuiz) {
          browser.runtime.sendMessage({
            action: "AUTO_EXPORT_ATTEMPT",
            attemptId: pendingFinishExport.attemptId,
            phase: "finish_answers",
            force: false
          });
        }
      });
    }
  }

  let inputDebounce = null;

  document.addEventListener("change", (e) => {
    if (e.target && e.target.closest(".que")) {
      saveCurrentPage();
    }
  });

  document.addEventListener("input", (e) => {
    if (e.target && e.target.closest(".que")) {
      clearTimeout(inputDebounce);
      inputDebounce = setTimeout(() => saveCurrentPage(), 150);
    }
  });

  document.addEventListener(
    "click",
    (e) => {
      const navTrigger = e.target.closest(
        ".submitbtns input, .submitbtns button, .qnbutton, a.endtestlink, input[name='next'], input[name='previous']"
      );
      if (navTrigger && document.querySelector(".que")) {
        saveCurrentPage();
      }
    },
    true
  );

  window.addEventListener("pagehide", () => {
    if (document.querySelector(".que")) {
      saveCurrentPage();
    }
  });

  window.addEventListener(
    "keydown",
    (e) => {
      if (e.altKey && e.shiftKey && e.code === "KeyG") {
        e.preventDefault();
        const currentCtx = Parser.getContextInfoFromDoc(document, window.location.href);
        const qMap = Parser.parseQuizMapFromDoc(document, window.location.href);
        autoSolveCurrentPage(currentCtx, qMap, true);
      } else if (e.altKey && e.shiftKey && e.code === "KeyC") {
        e.preventDefault();
        const { items } = Parser.parseQuestionsFromDoc(document, window.location.href);
        if (items.length) {
          const map = {};
          items.forEach((it) => (map[it.key] = it));
          const text = Fmt.formatQuizAsText(map, "clean_all", {});
          browser.runtime.sendMessage({ action: "COPY_TO_CLIPBOARD", text });
        }
      }
    },
    true
  );

  // === GŁÓWNA INICJALIZACJA ===
  const ctx = Parser.getContextInfoFromDoc(document, window.location.href);

  if (ctx.isAttemptPage) {
    saveCurrentPage().then(({ quizMap }) => {
      runAutomaticStartPipeline(ctx, quizMap);
    });
  } else if (ctx.isSummaryPage) {
    const quizMap = Parser.parseQuizMapFromDoc(document, window.location.href);
    saveItemsToStorage(ctx, [], quizMap).then(() => {
      autoRipMissingPages(ctx, quizMap);
    });
  } else if (ctx.isReviewPage) {
    saveCurrentPage();
  }

  setupFinishDetection(ctx);

  browser.runtime.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.action === "RESCRAPE") {
      return saveCurrentPage().then((res) => ({
        count: res.count,
        attemptId: res.ctx.attemptId
      }));
    }
    if (msg.action === "FORCE_SOLVE_PAGE") {
      const currentCtx = Parser.getContextInfoFromDoc(document, window.location.href);
      const qMap = Parser.parseQuizMapFromDoc(document, window.location.href);
      return autoSolveCurrentPage(currentCtx, qMap, true);
    }
    if (msg.action === "GET_CONTEXT") {
      return Promise.resolve(Parser.getContextInfoFromDoc(document, window.location.href));
    }
  });
})();
