(function (G) {
  const SESSION_PREFIX = "__gp_tp_";

  const cleanText = (raw) =>
    String(raw || "")
      .replace(/[\u200B-\u200D\uFEFF]/g, "")
      .replace(/\u00a0/g, " ")
      .replace(/\r\n?/g, "\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n[ \t]+/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .replace(/[ \t]{2,}/g, " ")
      .trim();

  function hashStr(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function extractCleanNode(el) {
    if (!el) return "";
    const c = el.cloneNode(true);
    c.querySelectorAll("script,style,input,.mdc-radio__background,.mdc-checkbox__background,.sr-only").forEach((n) => n.remove());
    c.querySelectorAll("br").forEach((b) => b.replaceWith(c.ownerDocument.createTextNode("\n")));
    c.querySelectorAll("p,li,tr,pre").forEach((b) => b.appendChild(c.ownerDocument.createTextNode("\n")));
    return cleanText(c.textContent);
  }

  function isVisible(el) {
    if (!el || el.closest(".mdc-dialog,[hidden],[aria-hidden='true']")) return false;
    const st = window.getComputedStyle(el);
    return st.display !== "none" && st.visibility !== "hidden";
  }

  function getTitle(doc) {
    const sels = [".test-name", ".exam-title", ".test-header h1", ".mdc-top-app-bar__title", "h1"];
    for (const s of sels) {
      const t = cleanText(doc.querySelector(s)?.textContent);
      if (t && !/^pytanie\s+\d+/i.test(t)) return t;
    }
    const dt = cleanText(
      (doc.title || "")
        .replace(/\s*[-–|]\s*Testportal.*$/i, "")
        .replace(/^(Strona pytania testowego|Formularz startowy)\s*/i, "")
    );
    return dt || "Testportal";
  }

  function getAttemptId(doc, url, forceNew = false) {
    let token = "";
    try {
      const u = new URL(url);
      token = u.searchParams.get("t") || u.searchParams.get("attempt") || "";
    } catch (_) {}
    const title = getTitle(doc);
    const key = SESSION_PREFIX + "att_" + (token || hashStr(title));
    try {
      if (!forceNew) {
        const existing = sessionStorage.getItem(key);
        if (existing) return existing;
      }
      const id = `tp_${token || hashStr(title)}_${Date.now().toString(36)}`;
      sessionStorage.setItem(key, id);
      sessionStorage.setItem(SESSION_PREFIX + "last", id);
      return id;
    } catch (_) {
      return `tp_${token || hashStr(title)}`;
    }
  }

  function getLastAttemptId(doc, url) {
    try {
      return sessionStorage.getItem(SESSION_PREFIX + "last") || getAttemptId(doc, url, false);
    } catch (_) {
      return getAttemptId(doc, url, false);
    }
  }

  function detectPageType(doc, url) {
    const href = String(url || "").toLowerCase();
    if (doc.querySelector("#questionForm .question_essence, .question_essence, #questionForm .question_answers")) {
      return "question";
    }
    if (
      doc.querySelector(".test-end-page, .test-result-container, .result-summary, .exam-result") ||
      href.includes("testresult") ||
      href.includes("finishtest") ||
      href.includes("showresult")
    ) {
      return "result";
    }
    if (
      href.includes("loadteststart") ||
      href.includes("starttest") ||
      doc.querySelector("#start-form-submit, form[action*='DoTestStart'], .start-form")
    ) {
      return "start";
    }
    return "other";
  }

  function parseProgress(doc, attemptId) {
    const sels = [".question_header_content", ".question-header", ".question_number", ".question-progress"];
    for (const s of sels) {
      const txt = cleanText(doc.querySelector(s)?.textContent);
      if (!txt) continue;
      const m = txt.match(/(\d+)\s*(?:\/|z|of)\s*(\d+)/i);
      if (m) return { number: m[1], total: parseInt(m[2], 10) };
      const single = txt.match(/(?:pytanie|question)\s*#?\s*(\d+)/i);
      if (single) return { number: single[1], total: 0 };
    }
    // Awaryjny licznik na wypadek braku nagłówka "Pytanie X/Y"
    const k = SESSION_PREFIX + "seq_" + attemptId;
    const qid = doc.querySelector('input[name="givenAnswer.id"]')?.value || "";
    try {
      const map = JSON.parse(sessionStorage.getItem(k) || "{}");
      const slot = qid || hashStr(extractCleanNode(doc.querySelector(".question_essence")).slice(0, 80));
      if (!map[slot]) {
        map[slot] = Object.keys(map).length + 1;
        sessionStorage.setItem(k, JSON.stringify(map));
      }
      return { number: String(map[slot]), total: 0 };
    } catch (_) {
      return { number: "1", total: 0 };
    }
  }

  function getChoiceControls(form) {
    const radios = Array.from(form.querySelectorAll('input[type="radio"]:not([disabled])')).filter((i) => !i.closest(".mdc-dialog"));
    if (radios.length) return { mode: "single", inputs: radios };
    const checks = Array.from(form.querySelectorAll('input[type="checkbox"]:not([disabled])')).filter((i) => !i.closest(".mdc-dialog"));
    if (checks.length) return { mode: "multiple", inputs: checks };
    return { mode: "none", inputs: [] };
  }

  function getOptionText(inp) {
    // Testportal ma dwa <label for="answer_..."> (pierwszy pusty w mdc-form-field, drugi z .answer_body)
    const row = inp.closest(".answer_container, .answer-row, .answer_option, li, tr");
    if (row) {
      const body = row.querySelector(".answer_body, .rich-text-answer, .answer_essence, .question_answer_wrap");
      const t = extractCleanNode(body || row);
      if (t) return t;
    }
    if (inp.id) {
      const labels = Array.from(document.querySelectorAll(`label[for="${CSS.escape(inp.id)}"]`));
      for (const l of labels) {
        const t = extractCleanNode(l);
        if (t) return t;
      }
    }
    return cleanText(inp.getAttribute("aria-label") || inp.value || "");
  }

  function getContext(doc, url, forceNewAttempt = false) {
    const pageType = detectPageType(doc, url);
    const attemptId = pageType === "result"
      ? getLastAttemptId(doc, url)
      : getAttemptId(doc, url, forceNewAttempt);
    const prog = pageType === "question" ? parseProgress(doc, attemptId) : { number: "", total: 0 };

    return {
      attemptId,
      cmid: "testportal",
      platform: "testportal",
      page: prog.number ? parseInt(prog.number, 10) : null,
      totalQuestions: prog.total || 0,
      title: `[TP] ${getTitle(doc)}`,
      pageType,
      isQuestion: pageType === "question",
      isStart: pageType === "start",
      isResult: pageType === "result"
    };
  }

  function parseCurrentQuestion(doc, url, ctx) {
    const form = doc.querySelector("#questionForm") || doc.body;
    const questionEl = form.querySelector(".question_essence, .question-essence, .question_text");
    const question = extractCleanNode(questionEl);

    const qId = form.querySelector('input[name="givenAnswer.id"]')?.value || "";
    const qTypeRaw = (form.querySelector('input[name="givenAnswer.questionType"]')?.value || "").toUpperCase();
    const prog = parseProgress(doc, ctx.attemptId);
    const qno = prog.number;

    const { mode, inputs } = getChoiceControls(form);
    const selects = Array.from(form.querySelectorAll("select:not([disabled])")).filter(isVisible);
    const textInputs = Array.from(
      form.querySelectorAll('textarea:not([disabled]), input[type="text"]:not([disabled]), input[type="number"]:not([disabled]), .mdc-text-field__input:not([disabled])')
    ).filter(isVisible);

    let type = "choice";
    let selectionMode = "single";
    const answers = [];
    const matchRows = [];
    const gapSelects = [];

    if (inputs.length > 0) {
      type = "choice";
      selectionMode = mode === "multiple" || qTypeRaw.includes("MULTI") ? "multiple" : "single";
      inputs.forEach((inp, idx) => {
        const text = getOptionText(inp) || `Opcja ${idx + 1}`;
        const letter = `${String.fromCharCode(97 + (idx % 26))}.`;
        answers.push({
          index: idx,
          letter,
          text,
          checked: Boolean(inp.checked || inp.hasAttribute("checked"))
        });
      });
    } else if (selects.length > 0) {
      type = "gapselect";
      selects.forEach((sel, gapIndex) => {
        const options = Array.from(sel.options).filter((o) => o.value !== "" && !o.disabled).map((o) => cleanText(o.textContent));
        const opt = sel.options[sel.selectedIndex];
        const val = opt && opt.value !== "" ? cleanText(opt.textContent) : "";
        gapSelects.push({ gapIndex, options, selected: val });
        if (val) answers.push({ letter: "", text: `Luka ${gapIndex + 1}: ${val}`, checked: true });
      });
    } else if (textInputs.length > 0) {
      type = "text";
      const vals = textInputs.map((el) => cleanText(el.value)).filter(Boolean);
      if (vals.length) {
        answers.push({ letter: "", text: vals.join(" | "), checked: true });
      }
    }

    if (!question && !answers.length && !textInputs.length && !selects.length) return null;

    const prompt =
      type === "choice" && selectionMode === "multiple"
        ? "Wybierz wszystkie poprawne odpowiedzi."
        : type === "choice"
        ? "Wybierz jedną poprawną odpowiedź."
        : "";

    const key = qId ? `tp_${qId}` : `tp_q_${qno}_${hashStr(question.slice(0, 80))}`;
    const total = prog.total || 0;
    const questionNumbers = total > 0
      ? Array.from({ length: total }, (_, i) => String(i + 1))
      : qno ? [qno] : [];

    return {
      item: {
        key,
        number: qno,
        page: qno ? parseInt(qno, 10) : null,
        type,
        selectionMode,
        prompt,
        question: question || "(pytanie obrazkowe)",
        answers,
        matchRows,
        gapSelects,
        rightAnswer: "",
        reviewState: "",
        url,
        updatedAt: new Date().toISOString()
      },
      quizMap: {
        totalQuestions: total,
        questionNumbers,
        pageUrlsByNumber: {}
      }
    };
  }

  G.TPParser = {
    cleanText,
    isVisible,
    getChoiceControls,
    getContext,
    parseCurrentQuestion
  };
})(typeof window !== "undefined" ? window : globalThis);
