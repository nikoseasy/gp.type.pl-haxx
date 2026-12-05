(function (globalScope) {
  const APP_VERSION = "0.0.8";

  const GRADE_THRESHOLDS = {
    "6": { grade: "6", min: 98, max: 100, label: "98–100%" },
    "5": { grade: "5", min: 89, max: 97, label: "89–97%" },
    "4": { grade: "4", min: 75, max: 88, label: "75–88%" },
    "3": { grade: "3", min: 56, max: 74, label: "56–74%" },
    "2": { grade: "2", min: 40, max: 55, label: "40–55%" },
    "1": { grade: "1", min: 0, max: 39, label: "0–39%" }
  };

  const PRESET_GEMINI_MODELS = [
    { id: "gemini-3.1-pro-preview", label: "gemini-3.1-pro-preview (Pro 3.1)" },
    { id: "gemini-3-pro-preview", label: "gemini-3-pro-preview (Pro 3.0)" },
    { id: "gemini-3-flash-preview", label: "gemini-3-flash-preview (Flash 3.0)" },
    { id: "gemini-2.5-pro", label: "gemini-2.5-pro (Pro 2.5)" },
    { id: "gemini-2.5-flash", label: "gemini-2.5-flash (Flash 2.5)" },
    { id: "gemini-2.5-flash-lite", label: "gemini-2.5-flash-lite (Flash-Lite 2.5)" }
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
    includeReviewAnswer: false
  };

  function getGradeSpec(grade) {
    const key = String(grade || "6");
    return GRADE_THRESHOLDS[key] || GRADE_THRESHOLDS["6"];
  }

  function mergeSettings(raw) {
    const merged = Object.assign({}, DEFAULT_SETTINGS, raw || {});
    if (!Array.isArray(merged.fetchedGeminiModels)) {
      merged.fetchedGeminiModels = [];
    }
    merged.targetGrade = getGradeSpec(merged.targetGrade).grade;
    merged.solveDelayMs = Math.max(0, Math.min(15000, parseInt(merged.solveDelayMs, 10) || 0));
    return merged;
  }

  function cryptoRandomInt(maxExclusive) {
    const n = Math.floor(maxExclusive);
    if (n <= 1) return 0;
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      const buf = new Uint32Array(1);
      const limit = Math.floor(0x100000000 / n) * n;
      let val = 0;
      do {
        crypto.getRandomValues(buf);
        val = buf[0];
      } while (val >= limit);
      return val % n;
    }
    return Math.floor(Math.random() * n);
  }

  function fisherYatesShuffle(arr) {
    const copy = arr.slice();
    for (let i = copy.length - 1; i > 0; i--) {
      const j = cryptoRandomInt(i + 1);
      const tmp = copy[i];
      copy[i] = copy[j];
      copy[j] = tmp;
    }
    return copy;
  }

  /**
   * Tworzy losowy plan celowych błędów gwarantujący zmieszczenie się w progu wybranej oceny.
   */
  function buildGradePlan(questionNumbers, targetGrade) {
    const spec = getGradeSpec(targetGrade);
    const uniqueNums = Array.from(
      new Set((questionNumbers || []).map((n) => String(n).trim()).filter(Boolean))
    );
    const total = uniqueNums.length;

    if (total === 0) {
      return {
        grade: spec.grade,
        minPct: spec.min,
        maxPct: spec.max,
        totalQuestions: 0,
        targetCorrect: 0,
        targetErrors: 0,
        expectedPct: 100,
        wrongQuestionNumbers: [],
        createdAt: new Date().toISOString()
      };
    }

    // 1. Zbierz wszystkie liczby poprawnych odpowiedzi C mieszczące się dokładnie w [min, max]%
    const exactCandidates = [];
    for (let c = 0; c <= total; c++) {
      const pct = (c / total) * 100;
      if (pct >= spec.min && pct <= spec.max) {
        exactCandidates.push(c);
      }
    }

    let chosenCorrect;
    if (exactCandidates.length > 0) {
      // Dla oceny 1 (0-39%) unikaj 0/N jeśli są dostępne niezerowe opcje (wygląda bardziej naturalnie)
      const filtered =
        spec.grade === "1" && exactCandidates.length > 1
          ? exactCandidates.filter((c) => c > 0)
          : exactCandidates;
      chosenCorrect = filtered[cryptoRandomInt(filtered.length)];
    } else {
      // Gdy dla małego N (np. 4 pytania) żaden ułamek nie wpada dokładnie w przedział (np. 89-97%),
      // wybierz wartość najbliższą środkowi przedziału (z uwzględnieniem losowania przy remisie).
      const midpoint = (spec.min + spec.max) / 2;
      let bestDist = Infinity;
      let bestCandidates = [];
      for (let c = 0; c <= total; c++) {
        const pct = (c / total) * 100;
        const dist = Math.abs(pct - midpoint);
        if (dist < bestDist - 1e-9) {
          bestDist = dist;
          bestCandidates = [c];
        } else if (Math.abs(dist - bestDist) <= 1e-9) {
          bestCandidates.push(c);
        }
      }
      chosenCorrect = bestCandidates[cryptoRandomInt(bestCandidates.length)];
    }

    const targetErrors = Math.max(0, total - chosenCorrect);
    const shuffled = fisherYatesShuffle(uniqueNums);
    const wrongQuestionNumbers = shuffled
      .slice(0, targetErrors)
      .sort((a, b) => (parseInt(a, 10) || 0) - (parseInt(b, 10) || 0));

    return {
      grade: spec.grade,
      minPct: spec.min,
      maxPct: spec.max,
      totalQuestions: total,
      targetCorrect: chosenCorrect,
      targetErrors: targetErrors,
      expectedPct: Math.round((chosenCorrect / total) * 1000) / 10,
      wrongQuestionNumbers: wrongQuestionNumbers,
      createdAt: new Date().toISOString()
    };
  }

  function sanitizeFilename(name) {
    return (
      (name || "quiz_moodle")
        .replace(/[\\/:*?"<>|]+/g, "_")
        .replace(/\s+/g, "_")
        .replace(/_+/g, "_")
        .replace(/^_|_$/g, "")
        .slice(0, 65) || "quiz_moodle"
    );
  }

  function getSortedQuestions(questionsMap) {
    return Object.values(questionsMap || {}).sort((a, b) => {
      const na = parseInt(a.number, 10);
      const nb = parseInt(b.number, 10);
      if (!Number.isNaN(na) && !Number.isNaN(nb) && na !== nb) {
        return na - nb;
      }
      const pa = parseInt(a.page, 10) || 0;
      const pb = parseInt(b.page, 10) || 0;
      if (pa !== pb) return pa - pb;
      return String(a.key || "").localeCompare(String(b.key || ""));
    });
  }

  function countAnsweredQuestions(questionsMap) {
    return getSortedQuestions(questionsMap).filter((q) => {
      const ans = Array.isArray(q.answers) ? q.answers : [];
      if (q.type === "text" || q.type === "match" || q.type === "gapselect" || q.type === "ddwtos") {
        return ans.some((a) => a.checked && a.text && a.text.trim().length > 0);
      }
      return ans.some((a) => a.checked);
    }).length;
  }

  function normalizeLetter(letter, index) {
    const cleaned = (letter || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
    if (cleaned) return `${cleaned}.`;
    const fallback = String.fromCharCode(97 + (index % 26));
    return `${fallback}.`;
  }

  function formatSingleQuestion(q, mode = "selected", options = {}) {
    const showPage = Boolean(options.showPage);
    const includeReviewAnswer = Boolean(options.includeReviewAnswer);

    const numLabel = q.number ? `Pytanie ${q.number}` : "Pytanie";
    const header = showPage && q.page ? `${numLabel} (strona ${q.page})` : numLabel;

    let answersToPrint = [];
    const allAnswers = Array.isArray(q.answers) ? q.answers : [];

    if (q.type === "text" || q.type === "match" || q.type === "gapselect" || q.type === "ddwtos") {
      answersToPrint = allAnswers.filter((a) => a.text && a.text.trim());
    } else if (mode === "all" || mode === "clean_all") {
      answersToPrint = allAnswers;
    } else {
      answersToPrint = allAnswers.filter((a) => a.checked);
    }

    const lines = [header, q.question || "(brak treści pytania)"];

    if (mode === "selected" && answersToPrint.length === 0) {
      lines.push("Odpowiedź:");
      lines.push("- (brak zaznaczonej odpowiedzi)");
    } else if (answersToPrint.length === 0) {
      lines.push("Odpowiedź:");
      lines.push("- (pytanie otwarte / brak opcji wyboru)");
    } else {
      const label = answersToPrint.length > 1 ? "Odpowiedzi:" : "Odpowiedź:";
      lines.push(label);

      answersToPrint.forEach((ans, idx) => {
        if (q.type === "text" || q.type === "match" || q.type === "gapselect" || q.type === "ddwtos") {
          lines.push(`- ${ans.text}`);
        } else {
          const letter = normalizeLetter(ans.letter, idx);
          const suffix = mode === "all" && ans.checked ? " [ZAZNACZONE]" : "";
          lines.push(`- ${letter} ${ans.text}${suffix}`);
        }
      });
    }

    if (includeReviewAnswer && q.rightAnswer) {
      lines.push(`Poprawna odpowiedź (przegląd): ${q.rightAnswer}`);
    }

    return lines.join("\n");
  }

  function formatQuizAsText(questionsMap, mode = "selected", options = {}) {
    const list = getSortedQuestions(questionsMap);
    const alwaysShowPage = Boolean(options.alwaysShowPage);

    const numberCounts = {};
    list.forEach((q) => {
      if (q.number) {
        numberCounts[q.number] = (numberCounts[q.number] || 0) + 1;
      }
    });

    return list
      .map((q) => {
        const duplicated = Boolean(q.number && numberCounts[q.number] > 1);
        return formatSingleQuestion(q, mode, {
          showPage: alwaysShowPage || duplicated,
          includeReviewAnswer: Boolean(options.includeReviewAnswer)
        });
      })
      .join("\n\n");
  }

  function formatDateTime(iso) {
    if (!iso) return "—";
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return "—";
      return d.toLocaleString("pl-PL", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit"
      });
    } catch (_) {
      return String(iso);
    }
  }

  function getMergedModelList(fetchedModels, currentModel) {
    const byId = new Map();

    (fetchedModels || []).forEach((m) => {
      const id = typeof m === "string" ? m : m && m.id;
      if (!id) return;
      const cleanId = id.replace(/^models\//, "");
      const label =
        m && m.displayName && m.displayName !== cleanId
          ? `${cleanId} — ${m.displayName}`
          : cleanId;
      byId.set(cleanId, { id: cleanId, label, fromApi: true });
    });

    PRESET_GEMINI_MODELS.forEach((p) => {
      if (!byId.has(p.id)) {
        byId.set(p.id, { id: p.id, label: p.label, fromApi: false });
      }
    });

    if (currentModel && !byId.has(currentModel)) {
      byId.set(currentModel, { id: currentModel, label: `${currentModel} (własny)`, fromApi: false });
    }

    return Array.from(byId.values());
  }

  globalScope.MoodleRipperFormatter = {
    APP_VERSION,
    GRADE_THRESHOLDS,
    PRESET_GEMINI_MODELS,
    DEFAULT_SETTINGS,
    getGradeSpec,
    mergeSettings,
    cryptoRandomInt,
    fisherYatesShuffle,
    buildGradePlan,
    getMergedModelList,
    sanitizeFilename,
    getSortedQuestions,
    countAnsweredQuestions,
    formatSingleQuestion,
    formatQuizAsText,
    formatDateTime
  };
})(typeof window !== "undefined" ? window : globalThis);
