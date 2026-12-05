const { Fmt } = window;
const activeLocks = new Set();
let storageQueue = Promise.resolve();

function withLock(fn) {
  const next = storageQueue.then(fn, fn);
  storageQueue = next.catch(() => {});
  return next;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return { ok: true }; }
  } catch (_) {}
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;left:-9999px";
    document.body.appendChild(ta);
    ta.focus(); ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return { ok: Boolean(ok) };
  } catch (e) { return { ok: false, error: String(e) }; }
}

function downloadFile(filename, content, mimeType = "text/plain;charset=utf-8") {
  const url = URL.createObjectURL(new Blob([content], { type: mimeType }));
  return browser.downloads.download({ url, filename: filename || "gp_type_pl.txt", saveAs: false, conflictAction: "uniquify" })
    .then((id) => {
      const clean = (d) => {
        if (d.id === id && d.state?.current !== "in_progress") {
          URL.revokeObjectURL(url);
          browser.downloads.onChanged.removeListener(clean);
        }
      };
      browser.downloads.onChanged.addListener(clean);
      return { ok: true, downloadId: id, filename };
    })
    .catch((e) => { URL.revokeObjectURL(url); return { ok: false, error: String(e) }; });
}

async function openSpelunkyTab() {
  const gameUrl = browser.runtime.getURL("spelunky/index.html");
  try {
    const tabs = await browser.tabs.query({});
    const existing = tabs.find((t) => t.url && t.url.startsWith(gameUrl));
    if (existing) {
      await browser.tabs.update(existing.id, { active: true });
      if (existing.windowId != null) await browser.windows.update(existing.windowId, { focused: true }).catch(() => {});
      return { ok: true, reused: true };
    }
  } catch (_) {}
  await browser.tabs.create({ url: gameUrl });
  return { ok: true, reused: false };
}

const saveSettingsPatch = (patch) => withLock(async () => {
  const { settings } = await browser.storage.local.get({ settings: Fmt.DEFAULT_SETTINGS });
  const merged = Fmt.mergeSettings(Object.assign({}, settings, patch || {}));
  await browser.storage.local.set({ settings: merged });
  return { ok: true, settings: merged };
});

const deleteAttempt = (attemptId) => withLock(async () => {
  const { attempts, activeAttemptId } = await browser.storage.local.get({ attempts: {}, activeAttemptId: null });
  if (attemptId === "__ALL__") {
    await browser.storage.local.set({ attempts: {}, activeAttemptId: null });
    return { ok: true };
  }
  delete attempts[attemptId];
  await browser.storage.local.set({ attempts, activeAttemptId: activeAttemptId === attemptId ? null : activeAttemptId });
  return { ok: true };
});

const upsertAttempt = (ctx, items, quizMap, opts = {}) => withLock(async () => {
  const { attempts } = await browser.storage.local.get({ attempts: {} });
  const now = new Date().toISOString();
  const att = attempts[ctx.attemptId] || {
    attemptId: ctx.attemptId, title: ctx.title, cmid: ctx.cmid,
    totalExpected: 0, finished: false, finishedAt: null, gradePlan: null,
    initialQuestionsDownloaded: false, autoDownloaded: false,
    questions: {}, createdAt: now, updatedAt: now
  };

  if (quizMap && quizMap.totalQuestions > (att.totalExpected || 0)) att.totalExpected = quizMap.totalQuestions;

  let count = 0;
  (items || []).forEach((it) => {
    const prev = att.questions[it.key];
    if (opts.onlyIfMissing && prev) return;
    if (!it.page && prev?.page) it.page = prev.page;
    if (!it.rightAnswer && prev?.rightAnswer) it.rightAnswer = prev.rightAnswer;
    if (!it.reviewState && prev?.reviewState) it.reviewState = prev.reviewState;
    att.questions[it.key] = it;
    count++;
  });

  att.updatedAt = now;
  if (!att.title || att.title.startsWith("quiz_")) att.title = ctx.title;
  if (ctx.cmid && !att.cmid) att.cmid = ctx.cmid;
  attempts[ctx.attemptId] = att;
  await browser.storage.local.set({ attempts, activeAttemptId: ctx.attemptId });
  return { ok: true, count, attemptId: ctx.attemptId };
});

const getOrCreateGradePlan = (attemptId, qNums, force = false) => withLock(async () => {
  const { attempts, settings } = await browser.storage.local.get({ attempts: {}, settings: Fmt.DEFAULT_SETTINGS });
  const s = Fmt.mergeSettings(settings);
  const att = attempts[attemptId];
  const nums = Array.from(new Set((qNums || []).map((n) => String(n).trim()).filter(Boolean)));

  if (att?.gradePlan && !force && att.gradePlan.grade === s.targetGrade && att.gradePlan.totalQuestions >= nums.length && att.gradePlan.totalQuestions > 0) {
    return { ok: true, gradePlan: att.gradePlan };
  }

  const pool = nums.length ? nums : att ? Object.values(att.questions || {}).map((q) => String(q.number || "").trim()).filter(Boolean) : [];
  const plan = Fmt.buildGradePlan(pool, s.targetGrade);
  if (att) {
    att.gradePlan = plan;
    attempts[attemptId] = att;
    await browser.storage.local.set({ attempts });
  }
  return { ok: true, gradePlan: plan };
});

async function handleAutoExport(attemptId, phase = "finish_answers", force = false) {
  if (!attemptId) return { ok: false, reason: "no_attempt_id" };
  const lockKey = `${attemptId}:${phase}`;
  if (activeLocks.has(lockKey)) return { ok: false, reason: "in_progress" };
  activeLocks.add(lockKey);

  try {
    const res = await withLock(async () => {
      const { attempts, pendingFinishExport, settings } = await browser.storage.local.get({
        attempts: {}, pendingFinishExport: null, settings: Fmt.DEFAULT_SETTINGS
      });
      const s = Fmt.mergeSettings(settings);
      const att = attempts[attemptId];
      if (!att || !Object.keys(att.questions || {}).length) return { ok: false, reason: "empty" };

      if (phase === "start_questions") {
        if (!force && (!s.autoDownloadQuestionsOnStart || att.initialQuestionsDownloaded)) return { ok: false, reason: "skipped" };
        att.initialQuestionsDownloaded = true;
        attempts[attemptId] = att;
        await browser.storage.local.set({ attempts });
        return {
          ok: true, dl: true,
          filename: `${Fmt.sanitizeFilename(att.title)}_podejscie_${attemptId}_pytania.txt`,
          content: Fmt.formatQuiz(att.questions, "clean_all", {})
        };
      }

      let dirty = false;
      if (!att.finished) { att.finished = true; att.finishedAt = new Date().toISOString(); dirty = true; }
      const toSave = { attempts };
      if (pendingFinishExport?.attemptId === attemptId) { toSave.pendingFinishExport = null; dirty = true; }

      if (!force && !s.autoDownloadOnFinish) {
        if (dirty) { attempts[attemptId] = att; await browser.storage.local.set(toSave); }
        return { ok: true, storedOnly: true };
      }
      if (!force && att.autoDownloaded) {
        if (dirty) { attempts[attemptId] = att; await browser.storage.local.set(toSave); }
        return { ok: false, reason: "already_downloaded" };
      }

      const mode = s.exportMode || "selected";
      att.autoDownloaded = true;
      attempts[attemptId] = att;
      await browser.storage.local.set(toSave);
      return {
        ok: true, dl: true,
        filename: `${Fmt.sanitizeFilename(att.title)}_podejscie_${attemptId}_${mode === "selected" ? "odpowiedzi" : "pelna_baza"}.txt`,
        content: Fmt.formatQuiz(att.questions, mode, { includeReviewAnswer: Boolean(s.includeReviewAnswer) })
      };
    });
    return res?.dl ? downloadFile(res.filename, res.content) : res;
  } finally {
    setTimeout(() => activeLocks.delete(lockKey), 2000);
  }
}

/* ======================== GEMINI API + GRADE ERROR ENGINE ======================== */

function extractJson(raw) {
  const s = (raw || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  if (!s) throw new Error("Pusta odpowiedź z Gemini.");
  try { return JSON.parse(s); } catch (_) {
    const a = s.indexOf("{"), b = s.lastIndexOf("}");
    if (a !== -1 && b > a) return JSON.parse(s.slice(a, b + 1));
    throw new Error("Niepoprawny JSON z Gemini.");
  }
}

function buildPrompt(q, mistake) {
  const out = [
    "Jesteś ekspertem z informatyki, sieci, elektroniki i przedmiotów zawodowych.",
    "Zwróć WYŁĄCZNIE poprawny obiekt JSON bez komentarza.",
    q.prompt ? `Instrukcja: ${q.prompt}` : "",
    `Pytanie: ${q.question}`, ""
  ].filter((x) => x !== "");

  if (q.type === "choice") {
    out.push(q.selectionMode === "multiple" ? "Typ: WIELOKROTNEGO WYBORU." : "Typ: JEDNOKROTNEGO WYBORU (dokładnie 1 opcja).");
    (q.answers || []).forEach((a, i) => out.push(`[${i}] ${a.letter} ${a.text}`));
    out.push(mistake
      ? 'Podaj poprawne indeksy w selectedIndices oraz 1-2 realistyczne BŁĘDNE indeksy spoza nich w wrongIndices: {"selectedIndices":[0],"wrongIndices":[1]}'
      : 'Zwróć JSON: {"selectedIndices":[0]}');
  } else if (q.type === "match") {
    out.push("Typ: DOPASOWANIE.");
    (q.matchRows || []).forEach((r) => out.push(`Wiersz ${r.rowIndex}: "${r.prompt}" -> ${JSON.stringify(r.options)}`));
    out.push('Zwróć JSON: {"matches":[{"rowIndex":0,"optionText":"dokładny tekst"}]}');
  } else if (q.type === "gapselect") {
    out.push("Typ: LUKI.");
    (q.gapSelects || []).forEach((g) => out.push(`Luka ${g.gapIndex}: ${JSON.stringify(g.options)}`));
    out.push('Zwróć JSON: {"gaps":[{"gapIndex":0,"optionText":"dokładny tekst"}]}');
  } else {
    out.push(mistake
      ? 'Typ: OTWARTA. Podaj realistyczną, drobną BŁĘDNĄ odpowiedź ucznia. JSON: {"textAnswer":"..."}'
      : 'Typ: OTWARTA. Podaj krótką, dokładną, poprawną odpowiedź. JSON: {"textAnswer":"..."}');
  }
  return out.join("\n");
}

function parseIdx(list, answers) {
  if (!Array.isArray(list)) return [];
  const out = [], max = (answers || []).length;
  list.forEach((v) => {
    let i = parseInt(v, 10);
    if (Number.isNaN(i) && typeof v === "string") {
      const c = v.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
      i = (answers || []).findIndex((a) => (a.letter || "").toLowerCase().replace(/[^a-z0-9]/g, "") === c);
    }
    if (!Number.isNaN(i) && i >= 0 && i < max && !out.includes(i)) out.push(i);
  });
  return out;
}

function applyErrorTransform(q, res, mistake) {
  if (!res || typeof res !== "object") return res;

  if (q.type === "choice") {
    const answers = q.answers || [], n = answers.length;
    if (!n) return res;
    const parsedIdx = parseIdx(res.selectedIndices, answers);
    const correct = parsedIdx.length ? parsedIdx : parseIdx(res.selectedLetters, answers);

    if (!mistake) {
      return { selectedIndices: q.selectionMode === "single" ? correct.slice(0, 1) : correct, intentionalMistake: false };
    }

    const cSet = new Set(correct);
    const wrongPool = Array.from({ length: n }, (_, i) => i).filter((i) => !cSet.has(i));
    const gemWrong = parseIdx(res.wrongIndices, answers).filter((i) => !cSet.has(i));

    if (q.selectionMode === "single") {
      const pick = gemWrong.length ? gemWrong[0] : wrongPool.length ? wrongPool[Fmt.randInt(wrongPool.length)] : null;
      return { selectedIndices: pick !== null ? [pick] : correct.slice(0, 1), intentionalMistake: pick !== null };
    }
    if (gemWrong.length) return { selectedIndices: gemWrong.slice(0, 2), intentionalMistake: true };
    if (wrongPool.length) {
      const k = Math.min(wrongPool.length, Math.max(1, Math.min(2, correct.length || 1)));
      return { selectedIndices: Fmt.shuffle(wrongPool).slice(0, k), intentionalMistake: true };
    }
    return { selectedIndices: n > 1 ? [0] : [], intentionalMistake: true };
  }

  const corruptSelects = (items, src, keyName) => items.map((m) => {
    const row = (src || []).find((r) => r[keyName] === m[keyName]);
    if (!row || (row.options || []).length < 2) return m;
    const cur = String(m.optionText || "").trim().toLowerCase();
    const others = row.options.filter((o) => o.trim().toLowerCase() !== cur);
    return others.length ? { [keyName]: m[keyName], optionText: others[Fmt.randInt(others.length)] } : m;
  });

  if (q.type === "match" && mistake && Array.isArray(res.matches)) {
    return { matches: corruptSelects(res.matches, q.matchRows, "rowIndex"), intentionalMistake: true };
  }
  if (q.type === "gapselect" && mistake && Array.isArray(res.gaps)) {
    return { gaps: corruptSelects(res.gaps, q.gapSelects, "gapIndex"), intentionalMistake: true };
  }
  return Object.assign({}, res, { intentionalMistake: Boolean(mistake) });
}

async function fetchTimeout(url, opts = {}, ms = 45000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, Object.assign({}, opts, { signal: ctrl.signal })); }
  finally { clearTimeout(t); }
}

function modelScore(id) {
  const s = id.toLowerCase(), m = s.match(/gemini-(\d+)(?:\.(\d+))?/);
  const maj = m ? +m[1] : 0, min = m && m[2] ? +m[2] : 0;
  const tier = s.includes("ultra") ? 5 : s.includes("pro") ? 4 : s.includes("flash") && !s.includes("lite") ? 3 : s.includes("lite") ? 2 : 1;
  return maj * 1000 + min * 100 + tier * 10 + (/tts|image|audio|embedding|robotics|computer-use|live/.test(s) ? -100 : 0);
}

async function listModels(apiKey) {
  const key = (apiKey || "").trim();
  if (!key) return { ok: false, error: "Brak klucza API." };
  try {
    const models = [];
    let tok = "", guard = 0;
    do {
      const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}&pageSize=100${tok ? `&pageToken=${encodeURIComponent(tok)}` : ""}`;
      const r = await fetchTimeout(url, {}, 20000);
      const d = await r.json().catch(() => null);
      if (!r.ok) return { ok: false, error: d?.error?.message || `HTTP ${r.status}` };
      (d?.models || []).forEach((m) => {
        const id = String(m.name || "").replace(/^models\//, "");
        if (/gemini/i.test(id) && (m.supportedGenerationMethods || []).includes("generateContent") && !/embedding|aqa|imagen|veo|tts|native-audio/i.test(id)) {
          models.push({ id, displayName: m.displayName || id });
        }
      });
      tok = d?.nextPageToken || "";
    } while (tok && ++guard < 4);

    models.sort((a, b) => (modelScore(b.id) - modelScore(a.id)) || a.id.localeCompare(b.id));
    await saveSettingsPatch({ fetchedGeminiModels: models, geminiApiKey: key });
    return { ok: true, models };
  } catch (e) {
    return { ok: false, error: e?.name === "AbortError" ? "Timeout połączenia." : String(e) };
  }
}

async function callGemini(apiKey, model, parts) {
  const key = (apiKey || "").trim(), mdl = (model || "gemini-2.5-pro").trim().replace(/^models\//, "");
  if (!key) return { ok: false, error: "Brak klucza Gemini API." };

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(mdl)}:generateContent?key=${encodeURIComponent(key)}`;
  const body = JSON.stringify({ contents: [{ role: "user", parts }], generationConfig: { temperature: 0.1, responseMimeType: "application/json" } });

  let lastErr = "Błąd API.";
  for (let i = 0; i < 2; i++) {
    try {
      const r = await fetchTimeout(url, { method: "POST", headers: { "Content-Type": "application/json" }, body }, 45000);
      const d = await r.json().catch(() => null);
      if (!r.ok) {
        lastErr = d?.error?.message || `HTTP ${r.status}`;
        if ((r.status === 429 || r.status === 500 || r.status === 503) && i === 0) { await sleep(1200); continue; }
        return { ok: false, error: lastErr };
      }
      const pList = d?.candidates?.[0]?.content?.parts || [];
      const visible = pList.filter((p) => !p.thought && typeof p.text === "string");
      const text = (visible.length ? visible : pList.filter((p) => typeof p.text === "string")).map((p) => p.text).join("\n");
      return { ok: true, result: extractJson(text) };
    } catch (e) {
      lastErr = e?.name === "AbortError" ? "Timeout odpowiedzi Gemini (45s)." : String(e);
      if (i === 0) { await sleep(800); continue; }
    }
  }
  return { ok: false, error: lastErr };
}

async function solveQuestion(q, images, mistake) {
  const { settings } = await browser.storage.local.get({ settings: Fmt.DEFAULT_SETTINGS });
  const s = Fmt.mergeSettings(settings);
  if (!s.geminiMasterEnabled) return { ok: false, disabled: true, error: "Gemini wyłączone." };
  if (!s.geminiApiKey.trim()) return { ok: false, error: "Brak klucza API." };

  const parts = [{ text: buildPrompt(q, Boolean(mistake)) }];
  if (s.sendImagesToGemini && Array.isArray(images)) {
    images.slice(0, 3).forEach((img) => img?.mimeType && img?.data && parts.push({ inlineData: img }));
  }

  const res = await callGemini(s.geminiApiKey, s.geminiModel, parts);
  const finalRes = res.ok && res.result ? applyErrorTransform(q, res.result, Boolean(mistake)) : null;

  await browser.storage.local.set({
    lastGeminiStatus: {
      ok: res.ok, model: s.geminiModel, grade: s.targetGrade,
      intentionalMistake: Boolean(mistake), questionNumber: q.number || "",
      error: res.ok ? "" : res.error, at: new Date().toISOString()
    }
  });
  return res.ok ? { ok: true, result: finalRes } : res;
}

browser.runtime.onMessage.addListener((m) => {
  if (!m) return;
  switch (m.action) {
    case "OPEN_SPELUNKY": return openSpelunkyTab();
    case "SAVE_SETTINGS": return saveSettingsPatch(m.patch);
    case "DELETE_ATTEMPT": return deleteAttempt(m.attemptId);
    case "UPSERT_ATTEMPT_DATA": return upsertAttempt(m.ctx, m.items, m.quizMap, m.options);
    case "GET_OR_CREATE_GRADE_PLAN": return getOrCreateGradePlan(m.attemptId, m.questionNumbers, m.forceRegenerate);
    case "COPY_TO_CLIPBOARD": return copyText(m.text || "");
    case "DOWNLOAD_TEXT_FILE": return downloadFile(m.filename, m.content, m.mimeType);
    case "AUTO_EXPORT_ATTEMPT": return handleAutoExport(m.attemptId, m.phase, m.force);
    case "SOLVE_QUESTION_GEMINI": return solveQuestion(m.question, m.images, m.shouldMakeMistake);
    case "LIST_GEMINI_MODELS": return listModels(m.apiKey);
    case "TEST_GEMINI_API":
      return callGemini(m.apiKey, m.model, [{ text: 'Zwróć JSON: {"status":"ok"}' }]).then((r) =>
        r.ok ? { ok: true, message: `Połączenie z ${m.model} działa.` } : { ok: false, message: `Błąd (${m.model}): ${r.error}` }
      );
  }
});
