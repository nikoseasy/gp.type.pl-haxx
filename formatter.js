(function (G) {
  const GRADES = {
    "6": { grade: "6", min: 98, max: 100, label: "98–100%" },
    "5": { grade: "5", min: 89, max: 97, label: "89–97%" },
    "4": { grade: "4", min: 75, max: 88, label: "75–88%" },
    "3": { grade: "3", min: 56, max: 74, label: "56–74%" },
    "2": { grade: "2", min: 40, max: 55, label: "40–55%" },
    "1": { grade: "1", min: 0, max: 39, label: "0–39%" }
  };

  const PRESET_MODELS = [
    ["gemini-3.1-pro-preview", "gemini-3.1-pro-preview (Pro 3.1)"],
    ["gemini-3-pro-preview", "gemini-3-pro-preview (Pro 3.0)"],
    ["gemini-3-flash-preview", "gemini-3-flash-preview (Flash 3.0)"],
    ["gemini-2.5-pro", "gemini-2.5-pro (Pro 2.5)"],
    ["gemini-2.5-flash", "gemini-2.5-flash (Flash 2.5)"],
    ["gemini-2.5-flash-lite", "gemini-2.5-flash-lite (Lite 2.5)"]
  ];

  const DEFAULT_SETTINGS = {
    geminiMasterEnabled: true,
    geminiApiKey: "",
    geminiModel: "gemini-2.5-pro",
    fetchedGeminiModels: [],
    targetGrade: "6",
    autoSolveEnabled: true,
    overwriteExistingAnswers: false,
    sendImagesToGemini: true,
    solveDelayMs: 350,
    autoRipAllPagesOnStart: true,
    autoDownloadQuestionsOnStart: false,
    autoDownloadOnFinish: false,
    exportMode: "selected",
    includeReviewAnswer: false,
    honestBypass: true
  };

  const getGradeSpec = (g) => GRADES[String(g || "6")] || GRADES["6"];

  function mergeSettings(raw) {
    const s = Object.assign({}, DEFAULT_SETTINGS, raw || {});
    if (!Array.isArray(s.fetchedGeminiModels)) s.fetchedGeminiModels = [];
    s.targetGrade = getGradeSpec(s.targetGrade).grade;
    s.solveDelayMs = Math.max(0, Math.min(15000, parseInt(s.solveDelayMs, 10) || 0));
    return s;
  }

  function randInt(max) {
    const n = Math.floor(max);
    if (n <= 1) return 0;
    if (typeof crypto !== "undefined" && crypto.getRandomValues) {
      const buf = new Uint32Array(1);
      const lim = Math.floor(0x100000000 / n) * n;
      let v;
      do { crypto.getRandomValues(buf); v = buf[0]; } while (v >= lim);
      return v % n;
    }
    return Math.floor(Math.random() * n);
  }

  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = randInt(i + 1);
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function buildGradePlan(qNums, targetGrade) {
    const spec = getGradeSpec(targetGrade);
    const nums = Array.from(new Set((qNums || []).map((n) => String(n).trim()).filter(Boolean)));
    const total = nums.length;
    if (!total) {
      return {
        grade: spec.grade, minPct: spec.min, maxPct: spec.max,
        totalQuestions: 0, targetCorrect: 0, targetErrors: 0,
        expectedPct: 100, wrongQuestionNumbers: [], createdAt: new Date().toISOString()
      };
    }

    const exact = [];
    for (let c = 0; c <= total; c++) {
      const pct = (c / total) * 100;
      if (pct >= spec.min && pct <= spec.max) exact.push(c);
    }

    let chosen;
    if (exact.length) {
      const pool = spec.grade === "1" && exact.length > 1 ? exact.filter((c) => c > 0) : exact;
      chosen = pool[randInt(pool.length)];
    } else {
      const mid = (spec.min + spec.max) / 2;
      let bestD = Infinity, best = [];
      for (let c = 0; c <= total; c++) {
        const d = Math.abs((c / total) * 100 - mid);
        if (d < bestD - 1e-9) { bestD = d; best = [c]; }
        else if (Math.abs(d - bestD) <= 1e-9) best.push(c);
      }
      chosen = best[randInt(best.length)];
    }

    const errors = Math.max(0, total - chosen);
    const wrong = shuffle(nums)
      .slice(0, errors)
      .sort((a, b) => (parseInt(a, 10) || 0) - (parseInt(b, 10) || 0));

    return {
      grade: spec.grade, minPct: spec.min, maxPct: spec.max,
      totalQuestions: total, targetCorrect: chosen, targetErrors: errors,
      expectedPct: Math.round((chosen / total) * 1000) / 10,
      wrongQuestionNumbers: wrong, createdAt: new Date().toISOString()
    };
  }

  const sanitizeFilename = (name) =>
    (name || "quiz_moodle").replace(/[\\/:*?"<>|]+/g, "_").replace(/\s+/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "").slice(0, 65) || "quiz_moodle";

  function getSortedQuestions(map) {
    return Object.values(map || {}).sort((a, b) => {
      const na = parseInt(a.number, 10), nb = parseInt(b.number, 10);
      if (!Number.isNaN(na) && !Number.isNaN(nb) && na !== nb) return na - nb;
      const pa = parseInt(a.page, 10) || 0, pb = parseInt(b.page, 10) || 0;
      return pa !== pb ? pa - pb : String(a.key || "").localeCompare(String(b.key || ""));
    });
  }

  const countAnswered = (map) =>
    getSortedQuestions(map).filter((q) =>
      (q.answers || []).some((a) => a.checked && (q.type === "choice" || (a.text && a.text.trim())))
    ).length;

  function normLetter(letter, idx) {
    const c = (letter || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
    return `${c || String.fromCharCode(97 + (idx % 26))}.`;
  }

  function formatSingle(q, mode = "selected", opts = {}) {
    const header = `${q.number ? `Pytanie ${q.number}` : "Pytanie"}${opts.showPage && q.page ? ` (strona ${q.page})` : ""}`;
    const all = Array.isArray(q.answers) ? q.answers : [];
    const isNonChoice = q.type !== "choice";
    const list = isNonChoice
      ? all.filter((a) => a.text && a.text.trim())
      : mode === "all" || mode === "clean_all"
      ? all
      : all.filter((a) => a.checked);

    const lines = [header, q.question || "(brak treści pytania)"];
    if (!list.length) {
      lines.push("Odpowiedź:", mode === "selected" ? "- (brak zaznaczonej odpowiedzi)" : "- (pytanie otwarte / brak opcji wyboru)");
    } else {
      lines.push(list.length > 1 ? "Odpowiedzi:" : "Odpowiedź:");
      list.forEach((a, i) => {
        if (isNonChoice) lines.push(`- ${a.text}`);
        else lines.push(`- ${normLetter(a.letter, i)} ${a.text}${mode === "all" && a.checked ? " [ZAZNACZONE]" : ""}`);
      });
    }
    if (opts.includeReviewAnswer && q.rightAnswer) {
      lines.push(`Poprawna odpowiedź (przegląd): ${q.rightAnswer}`);
    }
    return lines.join("\n");
  }

  function formatQuiz(map, mode = "selected", opts = {}) {
    const list = getSortedQuestions(map);
    const counts = {};
    list.forEach((q) => { if (q.number) counts[q.number] = (counts[q.number] || 0) + 1; });
    return list
      .map((q) => formatSingle(q, mode, {
        showPage: Boolean(opts.alwaysShowPage || (q.number && counts[q.number] > 1)),
        includeReviewAnswer: Boolean(opts.includeReviewAnswer)
      }))
      .join("\n\n");
  }

  function formatDate(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString("pl-PL", {
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit"
    });
  }

  function getMergedModels(fetched, current) {
    const byId = new Map();
    (fetched || []).forEach((m) => {
      const id = (typeof m === "string" ? m : m && m.id || "").replace(/^models\//, "");
      if (!id) return;
      const dn = m && m.displayName && m.displayName !== id ? `${id} — ${m.displayName}` : id;
      byId.set(id, { id, label: dn });
    });
    PRESET_MODELS.forEach(([id, label]) => { if (!byId.has(id)) byId.set(id, { id, label }); });
    if (current && !byId.has(current)) byId.set(current, { id: current, label: `${current} (własny)` });
    return Array.from(byId.values());
  }

  G.Fmt = {
    GRADES, DEFAULT_SETTINGS, getGradeSpec, mergeSettings,
    randInt, shuffle, buildGradePlan, sanitizeFilename,
    getSortedQuestions, countAnswered, formatSingle, formatQuiz,
    formatDate, getMergedModels
  };
})(typeof window !== "undefined" ? window : globalThis);
