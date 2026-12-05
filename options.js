const { Fmt } = window;
const $ = (id) => document.getElementById(id);

let attempts = {}, settings = Fmt.DEFAULT_SETTINGS;

const setMsg = (id, text, err = false) => {
  const el = $(id);
  el.textContent = text;
  el.style.color = err ? "#993330" : "#2d6a4f";
};

function renderGrade(grade) {
  const spec = Fmt.getGradeSpec(grade);
  settings.targetGrade = spec.grade;
  document.querySelectorAll("#gradeGrid .grade-btn").forEach((b) =>
    b.classList.toggle("active", b.dataset.grade === spec.grade)
  );
  $("gradeHint").textContent = `Aktywny próg: ocena ${spec.grade} (${spec.label}) — losowe pozycje błędów w całym teście.`;
}

function renderModels() {
  const sel = $("model");
  sel.innerHTML = "";
  Fmt.getMergedModels(settings.fetchedGeminiModels, settings.geminiModel).forEach((m) => {
    const o = document.createElement("option");
    o.value = m.id; o.textContent = m.label;
    if (m.id === settings.geminiModel) o.selected = true;
    sel.appendChild(o);
  });
}

function renderArchive() {
  const box = $("archiveList");
  const ids = Object.keys(attempts).sort((a, b) => (attempts[b].updatedAt || "").localeCompare(attempts[a].updatedAt || ""));
  box.innerHTML = "";
  if (!ids.length) {
    const d = document.createElement("div");
    d.style.cssText = "font-size:12px;color:#5a5a5a;padding:6px 0;";
    d.textContent = "Brak zapisanych podejść. Otwórz test na gp.type.pl, aby zapisać go w pamięci rozszerzenia.";
    box.appendChild(d);
    return;
  }

  ids.forEach((id) => {
    const att = attempts[id];
    const qCnt = Object.keys(att.questions || {}).length;
    const aCnt = Fmt.countAnswered(att.questions);

    const card = document.createElement("div");
    card.className = "att";

    const head = document.createElement("div");
    head.className = "att-head";
    const title = document.createElement("div");
    title.className = "att-title";
    title.textContent = `${att.title || "Quiz"} [#${id}]`;
    const badge = document.createElement("span");
    badge.className = `badge${att.finished ? " done" : ""}`;
    badge.textContent = att.finished ? "Ukończony" : "W trakcie";
    head.append(title, badge);

    const meta = document.createElement("div");
    meta.className = "att-meta";
    const plan = att.gradePlan ? ` • Cel: ocena ${att.gradePlan.grade} (${att.gradePlan.expectedPct}%)` : "";
    const dt = Fmt.formatDate(att.finished ? att.finishedAt : att.updatedAt);
    meta.textContent = `Pytania: ${qCnt}${att.totalExpected ? "/" + att.totalExpected : ""} • Odpowiedzi: ${aCnt}${plan} • ${dt}`;

    const pv = document.createElement("textarea");
    pv.className = "preview";
    pv.readOnly = true;

    const row = document.createElement("div");
    row.className = "row";
    row.style.marginBottom = "0";

    const mkBtn = (txt, cls, fn) => {
      const b = document.createElement("button");
      b.type = "button"; b.className = `wb-btn ${cls}`; b.textContent = txt;
      b.addEventListener("click", fn);
      return b;
    };

    const opts = () => ({ mode: $("exportMode").value || "selected", includeReviewAnswer: $("includeReviewAnswer").checked });

    const pvBtn = mkBtn("Podgląd", "wb-lgrey", () => {
      const show = pv.style.display !== "block";
      if (show) pv.value = Fmt.formatQuiz(att.questions, opts().mode, { includeReviewAnswer: opts().includeReviewAnswer });
      pv.style.display = show ? "block" : "none";
      pvBtn.textContent = show ? "Ukryj" : "Podgląd";
    });

    row.append(
      pvBtn,
      mkBtn("Kopiuj (wzór)", "wb-grey", async () => {
        const o = opts();
        const r = await browser.runtime.sendMessage({ action: "COPY_TO_CLIPBOARD", text: Fmt.formatQuiz(att.questions, o.mode, { includeReviewAnswer: o.includeReviewAnswer }) });
        setMsg("archiveStatus", r?.ok ? `Skopiowano podejście #${id}.` : "Błąd kopiowania.", !r?.ok);
      }),
      mkBtn("Pobierz .TXT", "wb-red", async () => {
        const o = opts();
        const fn = `${Fmt.sanitizeFilename(att.title)}_podejscie_${id}_odpowiedzi.txt`;
        const r = await browser.runtime.sendMessage({ action: "DOWNLOAD_TEXT_FILE", filename: fn, content: Fmt.formatQuiz(att.questions, o.mode, { includeReviewAnswer: o.includeReviewAnswer }) });
        setMsg("archiveStatus", r?.ok ? `Pobrano: ${fn}` : "Błąd pobierania.", !r?.ok);
      }),
      mkBtn("Pytania .TXT", "wb-lgrey", async () => {
        const fn = `${Fmt.sanitizeFilename(att.title)}_podejscie_${id}_pytania.txt`;
        const r = await browser.runtime.sendMessage({ action: "DOWNLOAD_TEXT_FILE", filename: fn, content: Fmt.formatQuiz(att.questions, "clean_all", { includeReviewAnswer: opts().includeReviewAnswer }) });
        setMsg("archiveStatus", r?.ok ? `Pobrano: ${fn}` : "Błąd pobierania.", !r?.ok);
      }),
      mkBtn("JSON", "wb-lgrey", async () => {
        const fn = `${Fmt.sanitizeFilename(att.title)}_podejscie_${id}.json`;
        const r = await browser.runtime.sendMessage({ action: "DOWNLOAD_TEXT_FILE", filename: fn, content: JSON.stringify(att, null, 2), mimeType: "application/json;charset=utf-8" });
        setMsg("archiveStatus", r?.ok ? `Pobrano: ${fn}` : "Błąd JSON.", !r?.ok);
      }),
      mkBtn("Usuń", "wb-dark", async () => {
        await browser.runtime.sendMessage({ action: "DELETE_ATTEMPT", attemptId: id });
        delete attempts[id];
        renderArchive();
        setMsg("archiveStatus", `Usunięto podejście #${id}.`);
      })
    );

    card.append(head, meta, row, pv);
    box.appendChild(card);
  });
}

function collectPatch() {
  const custom = $("customModel").value.trim().replace(/^models\//, "");
  return {
    geminiMasterEnabled: $("geminiMasterEnabled").checked,
    geminiApiKey: $("apiKey").value.trim(),
    geminiModel: custom || $("model").value || "gemini-2.5-pro",
    targetGrade: settings.targetGrade,
    solveDelayMs: Math.max(0, Math.min(15000, parseInt($("solveDelayMs").value, 10) || 0)),
    autoSolveEnabled: $("autoSolveEnabled").checked,
    overwriteExistingAnswers: $("overwriteExistingAnswers").checked,
    sendImagesToGemini: $("sendImagesToGemini").checked,
    autoRipAllPagesOnStart: $("autoRipAllPagesOnStart").checked,
    autoDownloadQuestionsOnStart: $("autoDownloadQuestionsOnStart").checked,
    autoDownloadOnFinish: $("autoDownloadOnFinish").checked,
    honestBypass: $("honestBypass").checked,
    includeReviewAnswer: $("includeReviewAnswer").checked,
    exportMode: $("exportMode").value
  };
}

async function save(toast = true) {
  const r = await browser.runtime.sendMessage({ action: "SAVE_SETTINGS", patch: collectPatch() });
  if (r?.settings) settings = r.settings;
  $("geminiBody").classList.toggle("disabled", !settings.geminiMasterEnabled);
  $("customModel").value = "";
  renderModels();
  if (toast) setMsg("status", `Zapisano (ocena ${settings.targetGrade}, ${settings.geminiModel}).`);
}

async function load() {
  const st = await browser.storage.local.get({ settings: Fmt.DEFAULT_SETTINGS, attempts: {} });
  settings = Fmt.mergeSettings(st.settings);
  attempts = st.attempts || {};

  $("geminiMasterEnabled").checked = settings.geminiMasterEnabled;
  $("geminiBody").classList.toggle("disabled", !settings.geminiMasterEnabled);
  if (document.activeElement !== $("apiKey")) $("apiKey").value = settings.geminiApiKey;
  if (document.activeElement !== $("solveDelayMs")) $("solveDelayMs").value = settings.solveDelayMs;
  $("autoSolveEnabled").checked = settings.autoSolveEnabled;
  $("overwriteExistingAnswers").checked = settings.overwriteExistingAnswers;
  $("sendImagesToGemini").checked = settings.sendImagesToGemini;
  $("autoRipAllPagesOnStart").checked = settings.autoRipAllPagesOnStart;
  $("autoDownloadQuestionsOnStart").checked = settings.autoDownloadQuestionsOnStart;
  $("autoDownloadOnFinish").checked = settings.autoDownloadOnFinish;
  $("honestBypass").checked = settings.honestBypass !== false;
  $("includeReviewAnswer").checked = settings.includeReviewAnswer;
  $("exportMode").value = settings.exportMode;

  renderGrade(settings.targetGrade);
  renderModels();
  renderArchive();
}

// Tabs
document.querySelectorAll(".tabs .wb-btn[data-tab]").forEach((b) => {
  b.addEventListener("click", () => {
    document.querySelectorAll(".tabs .wb-btn[data-tab]").forEach((x) => x.classList.toggle("active", x === b));
    document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${b.dataset.tab}`));
  });
});

$("openSpelunkyBtn").addEventListener("click", () => browser.runtime.sendMessage({ action: "OPEN_SPELUNKY" }));

document.querySelectorAll("#gradeGrid .grade-btn").forEach((b) =>
  b.addEventListener("click", () => { renderGrade(b.dataset.grade); save(true); })
);

$("toggleKeyBtn").addEventListener("click", () => {
  const show = $("apiKey").type === "password";
  $("apiKey").type = show ? "text" : "password";
  $("toggleKeyBtn").textContent = show ? "Ukryj" : "Pokaż";
});

$("fetchModelsBtn").addEventListener("click", async () => {
  const apiKey = $("apiKey").value.trim();
  if (!apiKey) return setMsg("status", "Najpierw wklej klucz API.", true);
  setMsg("status", "Pobieranie modeli…");
  const r = await browser.runtime.sendMessage({ action: "LIST_GEMINI_MODELS", apiKey });
  if (r?.ok) { settings.fetchedGeminiModels = r.models; renderModels(); setMsg("status", `Pobrano ${r.models.length} modeli.`); }
  else setMsg("status", `Błąd: ${r?.error || "?"}`, true);
});

$("saveBtn").addEventListener("click", () => save(true));
$("testBtn").addEventListener("click", async () => {
  await save(false);
  setMsg("status", `Testowanie ${settings.geminiModel}…`);
  const r = await browser.runtime.sendMessage({ action: "TEST_GEMINI_API", apiKey: settings.geminiApiKey, model: settings.geminiModel });
  setMsg("status", r?.message || "Błąd połączenia.", !r?.ok);
});

document.querySelectorAll('input[type="checkbox"],input[type="number"],select').forEach((el) =>
  el.addEventListener("change", () => save(el.id !== "autoDownloadOnFinish"))
);

$("exportAllTxtBtn").addEventListener("click", async () => {
  const ids = Object.keys(attempts).sort((a, b) => (attempts[b].updatedAt || "").localeCompare(attempts[a].updatedAt || ""));
  if (!ids.length) return setMsg("archiveStatus", "Archiwum jest puste.", true);
  const mode = $("exportMode").value, inc = $("includeReviewAnswer").checked;
  const content = ids.map((id) => `=== ${attempts[id].title || "Quiz"} [#${id}] ===\n\n${Fmt.formatQuiz(attempts[id].questions, mode, { includeReviewAnswer: inc })}`).join("\n\n\n");
  const fn = `gp_type_pl_archiwum_${new Date().toISOString().slice(0, 10)}.txt`;
  const r = await browser.runtime.sendMessage({ action: "DOWNLOAD_TEXT_FILE", filename: fn, content });
  setMsg("archiveStatus", r?.ok ? `Pobrano: ${fn}` : "Błąd pobierania.", !r?.ok);
});

$("exportAllJsonBtn").addEventListener("click", async () => {
  if (!Object.keys(attempts).length) return setMsg("archiveStatus", "Archiwum jest puste.", true);
  const fn = `gp_type_pl_kopia_${new Date().toISOString().slice(0, 10)}.json`;
  const r = await browser.runtime.sendMessage({ action: "DOWNLOAD_TEXT_FILE", filename: fn, content: JSON.stringify(attempts, null, 2), mimeType: "application/json;charset=utf-8" });
  setMsg("archiveStatus", r?.ok ? `Pobrano: ${fn}` : "Błąd JSON.", !r?.ok);
});

$("clearAllArchiveBtn").addEventListener("click", async () => {
  if (!Object.keys(attempts).length) return setMsg("archiveStatus", "Archiwum jest puste.");
  if (!confirm("Usunąć wszystkie zapisane podejścia?")) return;
  await browser.runtime.sendMessage({ action: "DELETE_ATTEMPT", attemptId: "__ALL__" });
  attempts = {};
  renderArchive();
  setMsg("archiveStatus", "Wyczyszczono archiwum.");
});

browser.storage.onChanged.addListener((ch, area) => {
  if (area === "local" && (ch.attempts || ch.settings)) load();
});

load();
