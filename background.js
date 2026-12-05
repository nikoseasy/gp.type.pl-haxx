const Fmt = window.MoodleRipperFormatter;
const activeLocks = new Set();

// Serializowana kolejka zapisu do browser.storage.local — eliminuje race conditions między stronami i tłem!
let storageQueue = Promise.resolve();
function withStorageLock(task) {
  const next = storageQueue.then(task, task);
  storageQueue = next.catch(() => {});
  return next;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function copyTextInBackground(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return { ok: true };
    }
  } catch (_) {}

  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return { ok: Boolean(ok) };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

function downloadTextFile(filename, content, mimeType = "text/plain;charset=utf-8") {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);

  return browser.downloads
    .download({
      url: url,
      filename: filename || "moodle_quiz.txt",
      saveAs: false,
      conflictAction: "uniquify"
    })
    .then((downloadId) => {
      const cleanup = (delta) => {
        if (delta.id === downloadId && delta.state && delta.state.current !== "in_progress") {
          URL.revokeObjectURL(url);
          browser.downloads.onChanged.removeListener(cleanup);
        }
      };
      browser.downloads.onChanged.addListener(cleanup);
      return { ok: true, downloadId, filename };
    })
    .catch((err) => {
      URL.revokeObjectURL(url);
      return { ok: false, error: String(err) };
    });
}

/* ======================== SERIALIZED STORAGE OPERATIONS ======================== */

function upsertAttemptData(ctx, items, quizMap, options = {}) {
  return withStorageLock(async () => {
    const onlyIfMissing = Boolean(options.onlyIfMissing);
    const storage = await browser.storage.local.get({
      attempts: {},
      activeAttemptId: null
    });

    const attempts = storage.attempts || {};
    const existing = attempts[ctx.attemptId] || {
      attemptId: ctx.attemptId,
      title: ctx.title,
      cmid: ctx.cmid,
      totalExpected: 0,
      finished: false,
      finishedAt: null,
      gradePlan: null,
      initialQuestionsDownloaded: false,
      autoDownloaded: false,
      questions: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    if (quizMap && quizMap.totalQuestions > (existing.totalExpected || 0)) {
      existing.totalExpected = quizMap.totalQuestions;
    }

    let addedOrUpdated = 0;
    (items || []).forEach((item) => {
      const prev = existing.questions[item.key];
      if (onlyIfMissing && prev) {
        return;
      }
      if (!item.page && prev && prev.page) item.page = prev.page;
      if (!item.rightAnswer && prev && prev.rightAnswer) item.rightAnswer = prev.rightAnswer;
      if (!item.reviewState && prev && prev.reviewState) item.reviewState = prev.reviewState;

      existing.questions[item.key] = item;
      addedOrUpdated++;
    });

    existing.updatedAt = new Date().toISOString();
    if (!existing.title || existing.title.startsWith("quiz_")) {
      existing.title = ctx.title;
    }
    if (ctx.cmid && !existing.cmid) {
      existing.cmid = ctx.cmid;
    }

    attempts[ctx.attemptId] = existing;

    await browser.storage.local.set({
      attempts,
      activeAttemptId: ctx.attemptId
    });

    return { ok: true, count: addedOrUpdated, attemptId: ctx.attemptId };
  });
}

function getOrCreateGradePlan(attemptId, questionNumbers, forceRegenerate = false) {
  return withStorageLock(async () => {
    const storage = await browser.storage.local.get({
      attempts: {},
      settings: Fmt.DEFAULT_SETTINGS
    });

    const settings = Fmt.mergeSettings(storage.settings);
    const attempts = storage.attempts || {};
    const attempt = attempts[attemptId];

    const normalizedNums = Array.from(
      new Set((questionNumbers || []).map((n) => String(n).trim()).filter(Boolean))
    );

    const targetGrade = settings.targetGrade;

    if (
      attempt &&
      attempt.gradePlan &&
      !forceRegenerate &&
      attempt.gradePlan.grade === targetGrade &&
      attempt.gradePlan.totalQuestions >= normalizedNums.length &&
      attempt.gradePlan.totalQuestions > 0
    ) {
      return { ok: true, gradePlan: attempt.gradePlan };
    }

    const pool =
      normalizedNums.length > 0
        ? normalizedNums
        : attempt
        ? Object.values(attempt.questions || {})
            .map((q) => String(q.number || "").trim())
            .filter(Boolean)
        : [];

    const plan = Fmt.buildGradePlan(pool, targetGrade);

    if (attempt) {
      attempt.gradePlan = plan;
      attempts[attemptId] = attempt;
      await browser.storage.local.set({ attempts });
    }

    return { ok: true, gradePlan: plan };
  });
}

async function handleAutoExport(attemptId, phase = "finish_answers", force = false) {
  if (!attemptId) return { ok: false, reason: "no_attempt_id" };
  const lockKey = `${attemptId}:${phase}`;
  if (activeLocks.has(lockKey)) return { ok: false, reason: "in_progress" };
  activeLocks.add(lockKey);

  try {
    const result = await withStorageLock(async () => {
      const storage = await browser.storage.local.get({
        attempts: {},
        pendingFinishExport: null,
        settings: Fmt.DEFAULT_SETTINGS
      });

      const settings = Fmt.mergeSettings(storage.settings);
      const attempts = storage.attempts || {};
      const attempt = attempts[attemptId];
      if (!attempt) return { ok: false, reason: "attempt_not_found" };

      const list = Fmt.getSortedQuestions(attempt.questions);
      if (!list.length) return { ok: false, reason: "empty" };

      if (phase === "start_questions") {
        if (!force && !settings.autoDownloadQuestionsOnStart) {
          return { ok: false, reason: "disabled" };
        }
        if (!force && attempt.initialQuestionsDownloaded) {
          return { ok: false, reason: "already_downloaded" };
        }

        const content = Fmt.formatQuizAsText(attempt.questions, "clean_all", {});
        const filename = `${Fmt.sanitizeFilename(attempt.title)}_podejscie_${attemptId}_pytania.txt`;

        attempt.initialQuestionsDownloaded = true;
        attempt.initialQuestionsDownloadedAt = new Date().toISOString();
        attempts[attemptId] = attempt;
        await browser.storage.local.set({ attempts });

        return { ok: true, shouldDownload: true, filename, content };
      }

      let dirty = false;
      if (!attempt.finished) {
        attempt.finished = true;
        attempt.finishedAt = new Date().toISOString();
        dirty = true;
      }

      const toSave = { attempts };
      if (storage.pendingFinishExport && storage.pendingFinishExport.attemptId === attemptId) {
        toSave.pendingFinishExport = null;
        dirty = true;
      }

      if (!force && !settings.autoDownloadOnFinish) {
        if (dirty) {
          attempts[attemptId] = attempt;
          await browser.storage.local.set(toSave);
        }
        return { ok: true, storedOnly: true, reason: "auto_download_disabled" };
      }

      if (!force && attempt.autoDownloaded) {
        if (dirty) {
          attempts[attemptId] = attempt;
          await browser.storage.local.set(toSave);
        }
        return { ok: false, reason: "already_downloaded" };
      }

      const mode = settings.exportMode || "selected";
      const content = Fmt.formatQuizAsText(attempt.questions, mode, {
        includeReviewAnswer: Boolean(settings.includeReviewAnswer)
      });

      const suffix = mode === "selected" ? "odpowiedzi" : "pelna_baza";
      const filename = `${Fmt.sanitizeFilename(attempt.title)}_podejscie_${attemptId}_${suffix}.txt`;

      attempt.autoDownloaded = true;
      attempt.autoDownloadedAt = new Date().toISOString();
      attempts[attemptId] = attempt;
      await browser.storage.local.set(toSave);

      return { ok: true, shouldDownload: true, filename, content };
    });

    if (result && result.shouldDownload) {
      return await downloadTextFile(result.filename, result.content);
    }
    return result;
  } finally {
    setTimeout(() => activeLocks.delete(lockKey), 2000);
  }
}

/* ======================== GEMINI API + GRADE ERROR ENGINE ======================== */

function extractJsonObject(rawText) {
  const cleaned = (rawText || "").trim();
  if (!cleaned) throw new Error("Pusta odpowiedź z Gemini.");

  const unfenced = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  try {
    return JSON.parse(unfenced);
  } catch (_) {
    const start = unfenced.indexOf("{");
    const end = unfenced.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return JSON.parse(unfenced.slice(start, end + 1));
    }
    throw new Error("Nie udało się sparsować JSON z odpowiedzi Gemini.");
  }
}

function buildQuestionPrompt(q, shouldMakeMistake) {
  const lines = [
    "Jesteś ekspertem z informatyki, sieci komputerowych, elektroniki, matematyki i przedmiotów zawodowych.",
    "Zwróć WYŁĄCZNIE poprawny obiekt JSON bez żadnego dodatkowego tekstu ani komentarza.",
    ""
  ];

  if (q.prompt) {
    lines.push(`Instrukcja z testu: ${q.prompt}`);
  }
  lines.push(`Pytanie: ${q.question}`);
  lines.push("");

  if (q.type === "choice") {
    if (q.selectionMode === "multiple") {
      lines.push("Typ pytania: WIELOKROTNEGO WYBORU (możesz wybrać jedną lub więcej poprawnych odpowiedzi).");
    } else {
      lines.push("Typ pytania: JEDNOKROTNEGO WYBORU (wybierz DOKŁADNIE JEDNĄ poprawną odpowiedź).");
    }
    lines.push("Dostępne opcje (indeks oraz litera):");
    (q.answers || []).forEach((a, idx) => {
      lines.push(`  [${idx}] ${a.letter} ${a.text}`);
    });
    lines.push("");
    if (shouldMakeMistake) {
      lines.push(
        "Zadanie: podaj w polu selectedIndices prawdziwie POPRAWNE indeksy, a w polu wrongIndices podaj 1-2 BŁĘDNE, lecz prawdopodobne (realistyczne dla ucznia) indeksy spoza selectedIndices."
      );
      lines.push(
        'Zwróć JSON dokładnie w formacie: {"selectedIndices": [0], "wrongIndices": [1]}'
      );
    } else {
      lines.push(
        'Zwróć JSON dokładnie w formacie: {"selectedIndices": [0]} (tablica liczb całkowitych odpowiadających poprawnym opcjom [idx]).'
      );
    }
  } else if (q.type === "match") {
    lines.push("Typ pytania: DOPASOWANIE.");
    (q.matchRows || []).forEach((r) => {
      lines.push(`  Wiersz ${r.rowIndex}: "${r.prompt}" -> opcje: ${JSON.stringify(r.options)}`);
    });
    lines.push("");
    lines.push(
      'Zwróć JSON z poprawnym dopasowaniem dokładnie w formacie: {"matches": [{"rowIndex": 0, "optionText": "dokładny tekst wybranej opcji"}]}'
    );
  } else if (q.type === "gapselect") {
    lines.push("Typ pytania: WYBIERZ BRAKUJĄCE SŁOWA W LUKACH.");
    (q.gapSelects || []).forEach((g) => {
      lines.push(`  Luka ${g.gapIndex}: opcje ${JSON.stringify(g.options)}`);
    });
    lines.push("");
    lines.push(
      'Zwróć JSON z poprawnym wyborem dokładnie w formacie: {"gaps": [{"gapIndex": 0, "optionText": "dokładny tekst wybranej opcji"}]}'
    );
  } else {
    lines.push("Typ pytania: OTWARTA / KRÓTKA ODPOWIEDŹ lub LICZBOWA.");
    if (shouldMakeMistake) {
      lines.push(
        "CELOWO podaj realistyczną, drobną BŁĘDNĄ odpowiedź typową dla ucznia (np. pomyłka rachunkowa lub pokrewne pojęcie), bez tłumaczenia."
      );
    } else {
      lines.push("Podaj zwięzłą, dokładną, poprawną odpowiedź (dla pytań liczbowych samą liczbę/wartość bez zbędnego opisu).");
    }
    lines.push('Zwróć JSON dokładnie w formacie: {"textAnswer": "twoja odpowiedź"}');
  }

  return lines.join("\n");
}

function parseIndicesList(rawList, answers) {
  if (!Array.isArray(rawList)) return [];
  const total = (answers || []).length;
  const out = [];
  rawList.forEach((val) => {
    let idx = parseInt(val, 10);
    if (Number.isNaN(idx) && typeof val === "string") {
      const cleaned = val.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
      const found = (answers || []).findIndex(
        (a) => (a.letter || "").toLowerCase().replace(/[^a-z0-9]/g, "") === cleaned
      );
      if (found !== -1) idx = found;
    }
    if (!Number.isNaN(idx) && idx >= 0 && idx < total && !out.includes(idx)) {
      out.push(idx);
    }
  });
  return out;
}

/**
 * Gwarantuje deterministycznie poprawne (lub celowo błędne) odpowiedzi gotowe do zaznaczenia w DOM.
 */
function applyIntentionalErrorTransform(q, geminiResult, shouldMakeMistake) {
  if (!geminiResult || typeof geminiResult !== "object") return geminiResult;

  if (q.type === "choice") {
    const answers = Array.isArray(q.answers) ? q.answers : [];
    const total = answers.length;
    if (total === 0) return geminiResult;

    let correctIndices = parseIndicesList(geminiResult.selectedIndices, answers);
    if (correctIndices.length === 0 && Array.isArray(geminiResult.selectedLetters)) {
      correctIndices = parseIndicesList(geminiResult.selectedLetters, answers);
    }

    if (!shouldMakeMistake) {
      return {
        selectedIndices:
          q.selectionMode === "single" && correctIndices.length > 0
            ? [correctIndices[0]]
            : correctIndices,
        intentionalMistake: false
      };
    }

    const correctSet = new Set(correctIndices);
    const wrongPool = [];
    for (let i = 0; i < total; i++) {
      if (!correctSet.has(i)) wrongPool.push(i);
    }

    // Preferuj realistyczną błędną odpowiedź od Gemini, jeśli jest ściśle rozłączna z poprawnymi
    const geminiWrong = parseIndicesList(geminiResult.wrongIndices, answers).filter(
      (idx) => !correctSet.has(idx)
    );

    if (q.selectionMode === "single") {
      let chosenWrong = null;
      if (geminiWrong.length > 0) {
        chosenWrong = geminiWrong[0];
      } else if (wrongPool.length > 0) {
        chosenWrong = wrongPool[Fmt.cryptoRandomInt(wrongPool.length)];
      }
      return {
        selectedIndices: chosenWrong !== null ? [chosenWrong] : correctIndices.slice(0, 1),
        intentionalMistake: chosenWrong !== null
      };
    }

    // Wielokrotny wybór: wybierz opcje ściśle spoza correctSet, aby pytanie straciło punkty
    if (geminiWrong.length > 0) {
      return {
        selectedIndices: geminiWrong.slice(0, Math.min(2, geminiWrong.length)),
        intentionalMistake: true
      };
    }

    if (wrongPool.length > 0) {
      const shuffledWrong = Fmt.fisherYatesShuffle(wrongPool);
      const pickCount = Math.min(shuffledWrong.length, Math.max(1, Math.min(2, correctIndices.length || 1)));
      return {
        selectedIndices: shuffledWrong.slice(0, pickCount),
        intentionalMistake: true
      };
    }

    // Skrajny przypadek: wszystkie opcje były poprawne -> zaznacz tylko pierwszą zamiast wszystkich
    return {
      selectedIndices: total > 1 ? [0] : [],
      intentionalMistake: true
    };
  }

  if (q.type === "match" && shouldMakeMistake && Array.isArray(geminiResult.matches)) {
    const corrupted = geminiResult.matches.map((m) => {
      const row = (q.matchRows || []).find((r) => r.rowIndex === m.rowIndex);
      if (!row || !Array.isArray(row.options) || row.options.length < 2) return m;
      const correctLower = String(m.optionText || "").trim().toLowerCase();
      const others = row.options.filter((o) => o.trim().toLowerCase() !== correctLower);
      if (!others.length) return m;
      return {
        rowIndex: m.rowIndex,
        optionText: others[Fmt.cryptoRandomInt(others.length)]
      };
    });
    return { matches: corrupted, intentionalMistake: true };
  }

  if (q.type === "gapselect" && shouldMakeMistake && Array.isArray(geminiResult.gaps)) {
    const corrupted = geminiResult.gaps.map((g) => {
      const gap = (q.gapSelects || []).find((x) => x.gapIndex === g.gapIndex);
      if (!gap || !Array.isArray(gap.options) || gap.options.length < 2) return g;
      const correctLower = String(g.optionText || "").trim().toLowerCase();
      const others = gap.options.filter((o) => o.trim().toLowerCase() !== correctLower);
      if (!others.length) return g;
      return {
        gapIndex: g.gapIndex,
        optionText: others[Fmt.cryptoRandomInt(others.length)]
      };
    });
    return { gaps: corrupted, intentionalMistake: true };
  }

  return Object.assign({}, geminiResult, { intentionalMistake: Boolean(shouldMakeMistake) });
}

function modelSortScore(id) {
  const lower = id.toLowerCase();
  const verMatch = lower.match(/gemini-(\d+)(?:\.(\d+))?/);
  const major = verMatch ? parseInt(verMatch[1], 10) : 0;
  const minor = verMatch && verMatch[2] ? parseInt(verMatch[2], 10) : 0;

  let tier = 1;
  if (lower.includes("ultra")) tier = 5;
  else if (lower.includes("pro")) tier = 4;
  else if (lower.includes("flash") && !lower.includes("lite")) tier = 3;
  else if (lower.includes("lite")) tier = 2;

  const isAudioOrImageOnly = /tts|image|audio|embedding|robotics|computer-use|live/.test(lower) ? -100 : 0;
  return major * 1000 + minor * 100 + tier * 10 + isAudioOrImageOnly;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 45000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, Object.assign({}, options, { signal: controller.signal }));
  } finally {
    clearTimeout(timer);
  }
}

async function listAvailableGeminiModels(apiKey) {
  const cleanKey = (apiKey || "").trim();
  if (!cleanKey) {
    return { ok: false, error: "Wklej najpierw własny klucz Gemini API." };
  }

  try {
    const models = [];
    let pageToken = "";
    let guard = 0;

    do {
      const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(
        cleanKey
      )}&pageSize=100${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;

      const resp = await fetchWithTimeout(url, {}, 20000);
      const data = await resp.json().catch(() => null);
      if (!resp.ok) {
        const msg = (data && data.error && data.error.message) || `HTTP ${resp.status}`;
        return { ok: false, error: msg };
      }

      if (Array.isArray(data && data.models)) {
        data.models.forEach((m) => {
          const methods = m.supportedGenerationMethods || [];
          const id = String(m.name || "").replace(/^models\//, "");
          if (
            id.toLowerCase().includes("gemini") &&
            methods.includes("generateContent") &&
            !/embedding|aqa|imagen|veo|tts|native-audio/i.test(id)
          ) {
            models.push({
              id,
              displayName: m.displayName || id
            });
          }
        });
      }

      pageToken = (data && data.nextPageToken) || "";
      guard++;
    } while (pageToken && guard < 4);

    models.sort((a, b) => {
      const diff = modelSortScore(b.id) - modelSortScore(a.id);
      return diff !== 0 ? diff : a.id.localeCompare(b.id);
    });

    await withStorageLock(async () => {
      const storage = await browser.storage.local.get({ settings: Fmt.DEFAULT_SETTINGS });
      const merged = Fmt.mergeSettings(storage.settings);
      merged.fetchedGeminiModels = models;
      merged.geminiApiKey = cleanKey;
      await browser.storage.local.set({ settings: merged });
    });

    return { ok: true, models };
  } catch (err) {
    return {
      ok: false,
      error: err && err.name === "AbortError" ? "Przekroczono limit czasu połączenia." : String(err)
    };
  }
}

async function callGeminiApi(apiKey, model, parts) {
  const cleanKey = (apiKey || "").trim();
  const cleanModel = (model || "gemini-2.5-pro").trim().replace(/^models\//, "");
  if (!cleanKey) {
    return { ok: false, error: "Brak klucza Gemini API w ustawieniach." };
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    cleanModel
  )}:generateContent?key=${encodeURIComponent(cleanKey)}`;

  const payload = {
    contents: [{ role: "user", parts }],
    generationConfig: {
      temperature: 0.1,
      responseMimeType: "application/json"
    }
  };

  let lastError = "Nieznany błąd API.";

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const resp = await fetchWithTimeout(
        endpoint,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        },
        45000
      );

      const data = await resp.json().catch(() => null);

      if (!resp.ok) {
        const msg =
          (data && data.error && data.error.message) ||
          `HTTP ${resp.status} ${resp.statusText}`;
        lastError = msg;

        // Jednorazowa ponowna próba przy przejściowym błędzie 429 / 500 / 503
        if ((resp.status === 429 || resp.status === 500 || resp.status === 503) && attempt === 0) {
          await sleep(1200);
          continue;
        }
        return { ok: false, error: msg };
      }

      const candidate = data && data.candidates && data.candidates[0];
      const allParts =
        candidate && candidate.content && Array.isArray(candidate.content.parts)
          ? candidate.content.parts
          : [];

      const nonThoughtParts = allParts.filter((p) => !p.thought && typeof p.text === "string");
      const fallbackParts =
        nonThoughtParts.length > 0
          ? nonThoughtParts
          : allParts.filter((p) => typeof p.text === "string");
      const textParts = fallbackParts.map((p) => p.text).join("\n");

      if (!textParts.trim()) {
        return { ok: false, error: "Gemini nie zwróciło tekstu odpowiedzi." };
      }

      const parsed = extractJsonObject(textParts);
      return { ok: true, result: parsed };
    } catch (err) {
      lastError =
        err && err.name === "AbortError"
          ? "Przekroczono limit czasu (45s) odpowiedzi Gemini."
          : String(err);
      if (attempt === 0) {
        await sleep(800);
        continue;
      }
    }
  }

  return { ok: false, error: lastError };
}

async function solveQuestionWithGemini(questionPayload, images, shouldMakeMistake = false) {
  const storage = await browser.storage.local.get({ settings: Fmt.DEFAULT_SETTINGS });
  const settings = Fmt.mergeSettings(storage.settings);

  if (!settings.geminiMasterEnabled) {
    return { ok: false, disabled: true, error: "Funkcje Gemini są wyłączone." };
  }

  if (!settings.geminiApiKey || !settings.geminiApiKey.trim()) {
    return { ok: false, error: "Brak skonfigurowanego klucza Gemini API." };
  }

  const parts = [{ text: buildQuestionPrompt(questionPayload, Boolean(shouldMakeMistake)) }];

  if (settings.sendImagesToGemini && Array.isArray(images) && images.length > 0) {
    images.slice(0, 3).forEach((img) => {
      if (img && img.mimeType && img.data) {
        parts.push({
          inlineData: {
            mimeType: img.mimeType,
            data: img.data
          }
        });
      }
    });
  }

  const res = await callGeminiApi(settings.geminiApiKey, settings.geminiModel, parts);

  let finalResult = res.result;
  if (res.ok && res.result) {
    finalResult = applyIntentionalErrorTransform(questionPayload, res.result, Boolean(shouldMakeMistake));
  }

  await browser.storage.local.set({
    lastGeminiStatus: {
      ok: res.ok,
      model: settings.geminiModel,
      grade: settings.targetGrade,
      intentionalMistake: Boolean(shouldMakeMistake),
      questionNumber: questionPayload.number || "",
      error: res.ok ? "" : res.error,
      at: new Date().toISOString()
    }
  });

  return res.ok ? { ok: true, result: finalResult } : res;
}

async function testGeminiConnection(apiKey, model) {
  const parts = [{ text: 'Zwróć dokładnie JSON: {"status": "ok"}' }];
  const res = await callGeminiApi(apiKey, model, parts);
  if (res.ok) {
    return { ok: true, message: `Połączenie z modelem ${model} działa poprawnie.` };
  }
  return { ok: false, message: `Błąd API (${model}): ${res.error}` };
}

browser.runtime.onMessage.addListener((message) => {
  if (!message) return;

  if (message.action === "UPSERT_ATTEMPT_DATA") {
    return upsertAttemptData(message.ctx, message.items, message.quizMap, message.options || {});
  }

  if (message.action === "GET_OR_CREATE_GRADE_PLAN") {
    return getOrCreateGradePlan(
      message.attemptId,
      message.questionNumbers || [],
      Boolean(message.forceRegenerate)
    );
  }

  if (message.action === "COPY_TO_CLIPBOARD") {
    return copyTextInBackground(message.text || "");
  }

  if (message.action === "DOWNLOAD_TEXT_FILE") {
    return downloadTextFile(message.filename, message.content, message.mimeType || "text/plain;charset=utf-8");
  }

  if (message.action === "AUTO_EXPORT_ATTEMPT") {
    return handleAutoExport(
      message.attemptId,
      message.phase || "finish_answers",
      Boolean(message.force)
    );
  }

  if (message.action === "SOLVE_QUESTION_GEMINI") {
    return solveQuestionWithGemini(
      message.question,
      message.images || [],
      Boolean(message.shouldMakeMistake)
    );
  }

  if (message.action === "TEST_GEMINI_API") {
    return testGeminiConnection(message.apiKey, message.model);
  }

  if (message.action === "LIST_GEMINI_MODELS") {
    return listAvailableGeminiModels(message.apiKey);
  }
});
