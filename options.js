const Fmt = window.MoodleRipperFormatter;
let cachedFetchedModels = [];
let cachedAttempts = {};
let selectedTargetGrade = "6";

function setStatus(msg, isError = false) {
  const el = document.getElementById("status");
  el.textContent = msg;
  el.style.color = isError ? "#fca5a5" : "#6ee7b7";
}

function setArchiveStatus(msg, isError = false) {
  const el = document.getElementById("archiveStatus");
  el.textContent = msg;
  el.style.color = isError ? "#fca5a5" : "#6ee7b7";
}

function setupTabs() {
  const buttons = document.querySelectorAll(".tab-btn[data-tab]");
  buttons.forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.tab;
      buttons.forEach((b) => b.classList.toggle("active", b === btn));
      document.querySelectorAll(".tab-panel").forEach((p) => {
        p.classList.toggle("active", p.id === `tab-${target}`);
      });
    });
  });
}

function updateMasterUi(enabled) {
  const body = document.getElementById("geminiBody");
  const desc = document.getElementById("masterDesc");
  if (enabled) {
    body.classList.remove("disabled-block");
    desc.textContent = "Włączone — automatyczne odpowiadanie i wywołania API aktywne.";
  } else {
    body.classList.add("disabled-block");
    desc.textContent = "Wyłączone — żadne zapytania do Gemini nie będą wysyłane (działa tylko archiwizacja).";
  }
}

function updateAutoDlUi(enabled) {
  const desc = document.getElementById("autoDlDesc");
  desc.textContent = enabled
    ? "Włączone — po zakończeniu testu plik .TXT zapisze się automatycznie w folderze Pobrane."
    : "Wyłączone — odpowiedzi zapisują się tylko w pamięci rozszerzenia (pobierasz ręcznie w Archiwum).";
}

function renderGradeSelection(grade) {
  const spec = Fmt.getGradeSpec(grade);
  selectedTargetGrade = spec.grade;

  document.querySelectorAll("#gradeGrid .grade-card").forEach((card) => {
    card.classList.toggle("active", card.dataset.grade === selectedTargetGrade);
  });

  const hint = document.getElementById("gradeHint");
  hint.textContent =
    selectedTargetGrade === "6"
      ? `Wybrana ocena: 6 (${spec.label}) — maksymalna trafność (celowe błędy tylko przy bardzo długich testach, jeśli mieszczą się w 98–100%).`
      : `Wybrana ocena: ${spec.grade} (${spec.label}) — program losuje w całym teście losowe pytania, w których Gemini celowo popełni błąd, aby zmieścić się w progu ${spec.label}.`;
}

function renderModelSelect(selectedModel) {
  const select = document.getElementById("model");
  const models = Fmt.getMergedModelList(cachedFetchedModels, selectedModel);
  select.innerHTML = "";

  models.forEach((m) => {
    const opt = document.createElement("option");
    opt.value = m.id;
    opt.textContent = m.label;
    if (m.id === selectedModel) opt.selected = true;
    select.appendChild(opt);
  });
}

function getExportOptions() {
  return {
    mode: document.getElementById("exportMode").value || "selected",
    includeReviewAnswer: document.getElementById("includeReviewAnswer").checked
  };
}

function renderArchive() {
  const container = document.getElementById("archiveList");
  const ids = Object.keys(cachedAttempts).sort((a, b) => {
    const ta = cachedAttempts[a].updatedAt || "";
    const tb = cachedAttempts[b].updatedAt || "";
    return tb.localeCompare(ta);
  });

  container.innerHTML = "";

  if (!ids.length) {
    const empty = document.createElement("div");
    empty.style.cssText = "font-size:13px;color:#8b9bb4;padding:10px 0;";
    empty.textContent =
      "Brak zapisanych podejść. Gdy otworzysz test na gp.type.pl, pytania i odpowiedzi pojawią się tutaj automatycznie.";
    container.appendChild(empty);
    return;
  }

  const { includeReviewAnswer } = getExportOptions();

  ids.forEach((id) => {
    const att = cachedAttempts[id];
    const qList = Fmt.getSortedQuestions(att.questions);
    const answeredCount = Fmt.countAnsweredQuestions(att.questions);
    const totalStr = att.totalExpected ? `/${att.totalExpected}` : "";

    const card = document.createElement("div");
    card.className = "attempt-item";

    const top = document.createElement("div");
    top.className = "attempt-top";

    const titleEl = document.createElement("div");
    titleEl.className = "attempt-title";
    titleEl.textContent = `${att.title || "Quiz"} [#${id}]`;

    const badge = document.createElement("span");
    badge.className = att.finished ? "pill pill-done" : "pill pill-live";
    badge.textContent = att.finished ? "Ukończony" : "W trakcie";

    top.appendChild(titleEl);
    top.appendChild(badge);

    const meta = document.createElement("div");
    meta.className = "attempt-meta";
    const timeLabel =
      att.finished && att.finishedAt
        ? `Ukończono: ${Fmt.formatDateTime(att.finishedAt)}`
        : `Aktualizacja: ${Fmt.formatDateTime(att.updatedAt)}`;
    const planNote = att.gradePlan
      ? ` • Cel: ocena ${att.gradePlan.grade} (${att.gradePlan.expectedPct}%, błędy: ${att.gradePlan.targetErrors})`
      : "";
    meta.textContent = `Pytania: ${qList.length}${totalStr} • Odpowiedzi: ${answeredCount}${planNote} • ${timeLabel}`;

    const btnRow = document.createElement("div");
    btnRow.className = "btn-row";
    btnRow.style.marginTop = "0";

    const previewBox = document.createElement("textarea");
    previewBox.className = "preview-box";
    previewBox.readOnly = true;

    const btnPreview = document.createElement("button");
    btnPreview.type = "button";
    btnPreview.className = "btn btn-secondary";
    btnPreview.textContent = "Podgląd";
    btnPreview.addEventListener("click", () => {
      if (previewBox.style.display === "block") {
        previewBox.style.display = "none";
        btnPreview.textContent = "Podgląd";
      } else {
        const opts = getExportOptions();
        previewBox.value = Fmt.formatQuizAsText(att.questions, opts.mode, {
          includeReviewAnswer: opts.includeReviewAnswer
        });
        previewBox.style.display = "block";
        btnPreview.textContent = "Ukryj podgląd";
      }
    });

    const btnCopySel = document.createElement("button");
    btnCopySel.type = "button";
    btnCopySel.className = "btn btn-success";
    btnCopySel.textContent = "Kopiuj (wzór)";
    btnCopySel.addEventListener("click", async () => {
      const opts = getExportOptions();
      const txt = Fmt.formatQuizAsText(att.questions, opts.mode, {
        includeReviewAnswer: opts.includeReviewAnswer
      });
      const res = await browser.runtime.sendMessage({ action: "COPY_TO_CLIPBOARD", text: txt });
      setArchiveStatus(
        res && res.ok ? `Skopiowano odpowiedzi podejścia #${id}.` : "Błąd kopiowania.",
        !(res && res.ok)
      );
    });

    const btnDlAns = document.createElement("button");
    btnDlAns.type = "button";
    btnDlAns.className = "btn btn-primary";
    btnDlAns.textContent = "Pobierz .TXT (odp.)";
    btnDlAns.addEventListener("click", async () => {
      const opts = getExportOptions();
      const txt = Fmt.formatQuizAsText(att.questions, opts.mode, {
        includeReviewAnswer: opts.includeReviewAnswer
      });
      const filename = `${Fmt.sanitizeFilename(att.title)}_podejscie_${id}_odpowiedzi.txt`;
      const res = await browser.runtime.sendMessage({
        action: "DOWNLOAD_TEXT_FILE",
        filename,
        content: txt
      });
      setArchiveStatus(res && res.ok ? `Pobrano: ${filename}` : "Błąd pobierania.", !(res && res.ok));
    });

    const btnDlQ = document.createElement("button");
    btnDlQ.type = "button";
    btnDlQ.className = "btn btn-secondary";
    btnDlQ.textContent = "Pytania .TXT";
    btnDlQ.addEventListener("click", async () => {
      const txt = Fmt.formatQuizAsText(att.questions, "clean_all", { includeReviewAnswer });
      const filename = `${Fmt.sanitizeFilename(att.title)}_podejscie_${id}_pytania.txt`;
      const res = await browser.runtime.sendMessage({
        action: "DOWNLOAD_TEXT_FILE",
        filename,
        content: txt
      });
      setArchiveStatus(res && res.ok ? `Pobrano: ${filename}` : "Błąd pobierania.", !(res && res.ok));
    });

    const btnDlJson = document.createElement("button");
    btnDlJson.type = "button";
    btnDlJson.className = "btn btn-secondary";
    btnDlJson.textContent = "JSON";
    btnDlJson.addEventListener("click", async () => {
      const content = JSON.stringify(att, null, 2);
      const filename = `${Fmt.sanitizeFilename(att.title)}_podejscie_${id}.json`;
      const res = await browser.runtime.sendMessage({
        action: "DOWNLOAD_TEXT_FILE",
        filename,
        content,
        mimeType: "application/json;charset=utf-8"
      });
      setArchiveStatus(res && res.ok ? `Pobrano: ${filename}` : "Błąd pobierania JSON.", !(res && res.ok));
    });

    const btnDel = document.createElement("button");
    btnDel.type = "button";
    btnDel.className = "btn btn-danger";
    btnDel.textContent = "Usuń";
    btnDel.addEventListener("click", async () => {
      delete cachedAttempts[id];
      await browser.storage.local.set({ attempts: cachedAttempts });
      renderArchive();
      setArchiveStatus(`Usunięto podejście #${id}.`);
    });

    btnRow.appendChild(btnPreview);
    btnRow.appendChild(btnCopySel);
    btnRow.appendChild(btnDlAns);
    btnRow.appendChild(btnDlQ);
    btnRow.appendChild(btnDlJson);
    btnRow.appendChild(btnDel);

    card.appendChild(top);
    card.appendChild(meta);
    card.appendChild(btnRow);
    card.appendChild(previewBox);
    container.appendChild(card);
  });
}

async function loadOptions() {
  const storage = await browser.storage.local.get({
    settings: Fmt.DEFAULT_SETTINGS,
    attempts: {}
  });
  const s = Fmt.mergeSettings(storage.settings);
  cachedAttempts = storage.attempts || {};
  cachedFetchedModels = s.fetchedGeminiModels || [];

  document.getElementById("geminiMasterEnabled").checked = s.geminiMasterEnabled;
  updateMasterUi(s.geminiMasterEnabled);

  renderGradeSelection(s.targetGrade);

  document.getElementById("autoDownloadOnFinish").checked = s.autoDownloadOnFinish;
  updateAutoDlUi(s.autoDownloadOnFinish);

  document.getElementById("apiKey").value = s.geminiApiKey || "";
  renderModelSelect(s.geminiModel);
  document.getElementById("customModel").value = "";

  document.getElementById("solveDelayMs").value = s.solveDelayMs;
  document.getElementById("autoSolveEnabled").checked = s.autoSolveEnabled;
  document.getElementById("overwriteExistingAnswers").checked = s.overwriteExistingAnswers;
  document.getElementById("sendImagesToGemini").checked = s.sendImagesToGemini;
  document.getElementById("autoRipAllPagesOnStart").checked = s.autoRipAllPagesOnStart;
  document.getElementById("autoDownloadQuestionsOnStart").checked = s.autoDownloadQuestionsOnStart;
  document.getElementById("includeReviewAnswer").checked = s.includeReviewAnswer;
  document.getElementById("exportMode").value = s.exportMode || "selected";

  renderArchive();
}

function collectSettings() {
  const custom = document.getElementById("customModel").value.trim().replace(/^models\//, "");
  const model = custom || document.getElementById("model").value || "gemini-2.5-pro";
  return {
    geminiMasterEnabled: document.getElementById("geminiMasterEnabled").checked,
    geminiApiKey: document.getElementById("apiKey").value.trim(),
    geminiModel: model,
    fetchedGeminiModels: cachedFetchedModels,
    targetGrade: selectedTargetGrade,
    solveDelayMs: Math.max(0, Math.min(15000, parseInt(document.getElementById("solveDelayMs").value, 10) || 0)),
    autoSolveEnabled: document.getElementById("autoSolveEnabled").checked,
    overwriteExistingAnswers: document.getElementById("overwriteExistingAnswers").checked,
    sendImagesToGemini: document.getElementById("sendImagesToGemini").checked,
    autoRipAllPagesOnStart: document.getElementById("autoRipAllPagesOnStart").checked,
    autoDownloadQuestionsOnStart: document.getElementById("autoDownloadQuestionsOnStart").checked,
    autoDownloadOnFinish: document.getElementById("autoDownloadOnFinish").checked,
    includeReviewAnswer: document.getElementById("includeReviewAnswer").checked,
    exportMode: document.getElementById("exportMode").value
  };
}

async function saveOptions(quiet = false) {
  const settings = collectSettings();
  await browser.storage.local.set({ settings });
  renderModelSelect(settings.geminiModel);
  if (document.getElementById("customModel").value.trim()) {
    document.getElementById("customModel").value = "";
  }
  if (!quiet) {
    setStatus(`Zapisano (ocena ${settings.targetGrade}, model ${settings.geminiModel}).`);
  }
}

// Obsługa kliknięć na kafelki ocen
document.querySelectorAll("#gradeGrid .grade-card").forEach((card) => {
  card.addEventListener("click", async () => {
    renderGradeSelection(card.dataset.grade);
    await saveOptions(false);
  });
});

document.getElementById("exportAllTxtBtn").addEventListener("click", async () => {
  const ids = Object.keys(cachedAttempts).sort((a, b) =>
    (cachedAttempts[b].updatedAt || "").localeCompare(cachedAttempts[a].updatedAt || "")
  );
  if (!ids.length) return setArchiveStatus("Archiwum jest puste.", true);

  const opts = getExportOptions();
  const sections = ids.map((id) => {
    const att = cachedAttempts[id];
    const header = `==================== ${att.title || "Quiz"} [#${id}] ====================`;
    const body = Fmt.formatQuizAsText(att.questions, opts.mode, {
      includeReviewAnswer: opts.includeReviewAnswer
    });
    return `${header}\n\n${body}`;
  });

  const filename = `gp_type_pl_archiwum_${new Date().toISOString().slice(0, 10)}.txt`;
  const res = await browser.runtime.sendMessage({
    action: "DOWNLOAD_TEXT_FILE",
    filename,
    content: sections.join("\n\n\n")
  });
  setArchiveStatus(res && res.ok ? `Pobrano: ${filename}` : "Błąd pobierania.", !(res && res.ok));
});

document.getElementById("exportAllJsonBtn").addEventListener("click", async () => {
  if (!Object.keys(cachedAttempts).length) return setArchiveStatus("Archiwum jest puste.", true);
  const filename = `gp_type_pl_kopia_${new Date().toISOString().slice(0, 10)}.json`;
  const res = await browser.runtime.sendMessage({
    action: "DOWNLOAD_TEXT_FILE",
    filename,
    content: JSON.stringify(cachedAttempts, null, 2),
    mimeType: "application/json;charset=utf-8"
  });
  setArchiveStatus(res && res.ok ? `Pobrano kopię: ${filename}` : "Błąd pobierania JSON.", !(res && res.ok));
});

document.getElementById("clearAllArchiveBtn").addEventListener("click", async () => {
  if (!Object.keys(cachedAttempts).length) return setArchiveStatus("Archiwum jest już puste.");
  if (!window.confirm("Czy na pewno usunąć wszystkie zapisane podejścia?")) return;
  cachedAttempts = {};
  await browser.storage.local.set({ attempts: {}, activeAttemptId: null });
  renderArchive();
  setArchiveStatus("Wyczyszczono archiwum.");
});

document.getElementById("autoDownloadOnFinish").addEventListener("change", async (e) => {
  updateAutoDlUi(e.target.checked);
  await saveOptions(true);
});

document.getElementById("geminiMasterEnabled").addEventListener("change", async (e) => {
  updateMasterUi(e.target.checked);
  await saveOptions(true);
  setStatus(e.target.checked ? "Funkcje Gemini: włączone." : "Funkcje Gemini: wyłączone.");
});

document.getElementById("toggleKeyBtn").addEventListener("click", () => {
  const inp = document.getElementById("apiKey");
  const btn = document.getElementById("toggleKeyBtn");
  if (inp.type === "password") {
    inp.type = "text";
    btn.textContent = "Ukryj";
  } else {
    inp.type = "password";
    btn.textContent = "Pokaż";
  }
});

document.getElementById("fetchModelsBtn").addEventListener("click", async () => {
  const apiKey = document.getElementById("apiKey").value.trim();
  if (!apiKey) return setStatus("Najpierw wklej klucz Gemini API.", true);
  setStatus("Pobieranie listy modeli z konta API...", false);
  const res = await browser.runtime.sendMessage({ action: "LIST_GEMINI_MODELS", apiKey });
  if (res && res.ok && Array.isArray(res.models)) {
    cachedFetchedModels = res.models;
    const current = document.getElementById("customModel").value.trim() || document.getElementById("model").value;
    renderModelSelect(current);
    setStatus(`Pobrano ${res.models.length} modeli z konta API.`, false);
  } else {
    setStatus(`Błąd pobierania modeli: ${(res && res.error) || "błąd sieci"}`, true);
  }
});

document.getElementById("saveBtn").addEventListener("click", () => saveOptions(false));

document.getElementById("testBtn").addEventListener("click", async () => {
  const s = collectSettings();
  await browser.storage.local.set({ settings: s });
  renderModelSelect(s.geminiModel);
  setStatus(`Testowanie ${s.geminiModel}...`, false);
  const res = await browser.runtime.sendMessage({
    action: "TEST_GEMINI_API",
    apiKey: s.geminiApiKey,
    model: s.geminiModel
  });
  if (res && res.ok) {
    setStatus(res.message, false);
  } else {
    setStatus((res && res.message) || "Nie udało się połączyć z Gemini API.", true);
  }
});

document
  .querySelectorAll(
    "#autoSolveEnabled, #overwriteExistingAnswers, #sendImagesToGemini, #autoRipAllPagesOnStart, #autoDownloadQuestionsOnStart, #includeReviewAnswer, #exportMode, #model"
  )
  .forEach((el) => {
    el.addEventListener("change", () => saveOptions(false));
  });

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.attempts) {
    cachedAttempts = changes.attempts.newValue || {};
    renderArchive();
  }
  if (changes.settings && changes.settings.newValue) {
    const s = Fmt.mergeSettings(changes.settings.newValue);
    document.getElementById("autoDownloadOnFinish").checked = s.autoDownloadOnFinish;
    updateAutoDlUi(s.autoDownloadOnFinish);
    document.getElementById("geminiMasterEnabled").checked = s.geminiMasterEnabled;
    updateMasterUi(s.geminiMasterEnabled);
    renderGradeSelection(s.targetGrade);
  }
});

document.getElementById("openSpelunkyBtn").addEventListener("click", async () => {
  const gameUrl = browser.runtime.getURL("spelunky/index.html");
  try {
    const tabs = await browser.tabs.query({});
    const existing = tabs.find((t) => t.url && t.url.startsWith(gameUrl));
    if (existing) {
      await browser.tabs.update(existing.id, { active: true });
      if (existing.windowId != null) {
        await browser.windows.update(existing.windowId, { focused: true }).catch(() => {});
      }
      return;
    }
  } catch (_) {}
  await browser.tabs.create({ url: gameUrl });
});

setupTabs();
loadOptions();
