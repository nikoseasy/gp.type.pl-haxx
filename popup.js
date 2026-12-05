const Fmt = window.MoodleRipperFormatter;

let cachedAttempts = {};
let selectedAttemptId = null;
let currentSettings = Fmt.DEFAULT_SETTINGS;

function setStatus(text) {
  document.getElementById("status").textContent = text;
}

function updateUiFromSettings() {
  const autoDlOn = Boolean(currentSettings.autoDownloadOnFinish);
  document.getElementById("autoDlSwitch").checked = autoDlOn;
  const autoDlSub = document.getElementById("autoDlSub");
  autoDlSub.textContent = autoDlOn
    ? "Włączone (auto-zapis .TXT po teście)"
    : "Wyłączone (zapis w danych rozszerzenia)";
  autoDlSub.style.color = autoDlOn ? "#6ee7b7" : "#8b9bb4";

  const on = Boolean(currentSettings.geminiMasterEnabled);
  document.getElementById("masterSwitch").checked = on;
  const sub = document.getElementById("masterSub");
  const controls = document.getElementById("geminiControls");

  if (on) {
    controls.classList.remove("disabled");
    const hasKey = Boolean(currentSettings.geminiApiKey && currentSettings.geminiApiKey.trim());
    sub.textContent = hasKey ? `${currentSettings.geminiModel}` : "Włączone — podaj klucz API";
    sub.style.color = hasKey ? "#6ee7b7" : "#fbbf24";
  } else {
    controls.classList.add("disabled");
    sub.textContent = "Wyłączone całkowicie";
    sub.style.color = "#8b9bb4";
  }

  const spec = Fmt.getGradeSpec(currentSettings.targetGrade);
  document.getElementById("gradeRangeLabel").textContent = `Ocena ${spec.grade} • ${spec.label}`;
  document.querySelectorAll("#quickGradePills .grade-pill").forEach((pill) => {
    pill.classList.toggle("active", pill.dataset.grade === spec.grade);
  });
}

function renderQuickModels() {
  const sel = document.getElementById("quickModel");
  const models = Fmt.getMergedModelList(currentSettings.fetchedGeminiModels, currentSettings.geminiModel);
  sel.innerHTML = "";
  models.forEach((m) => {
    const opt = document.createElement("option");
    opt.value = m.id;
    opt.textContent = m.label;
    if (m.id === currentSettings.geminiModel) opt.selected = true;
    sel.appendChild(opt);
  });
}

async function persistSettings(patch) {
  currentSettings = Fmt.mergeSettings(Object.assign({}, currentSettings, patch));
  await browser.storage.local.set({ settings: currentSettings });
  updateUiFromSettings();
  renderQuickModels();
}

async function loadState() {
  const storage = await browser.storage.local.get({
    attempts: {},
    activeAttemptId: null,
    settings: Fmt.DEFAULT_SETTINGS,
    lastGeminiStatus: null
  });

  cachedAttempts = storage.attempts || {};
  currentSettings = Fmt.mergeSettings(storage.settings);

  const keyInput = document.getElementById("quickApiKey");
  if (document.activeElement !== keyInput) {
    keyInput.value = currentSettings.geminiApiKey || "";
  }
  updateUiFromSettings();
  renderQuickModels();

  const lastEl = document.getElementById("lastGeminiInfo");
  if (storage.lastGeminiStatus) {
    const st = storage.lastGeminiStatus;
    if (st.ok) {
      const errTag = st.intentionalMistake ? " • celowy błąd" : "";
      lastEl.textContent = `Ostatnio: Pyt. ${st.questionNumber || "?"} (ocena ${st.grade || currentSettings.targetGrade}${errTag}) — OK`;
    } else {
      lastEl.textContent = `Ostatni błąd (${st.model || ""}): ${st.error}`;
    }
  } else {
    lastEl.textContent = "";
  }

  let tabAttemptId = null;
  try {
    const tabs = await browser.tabs.query({ active: true, currentWindow: true });
    if (tabs.length) {
      const ctx = await browser.tabs.sendMessage(tabs[0].id, { action: "GET_CONTEXT" });
      if (ctx && ctx.attemptId && cachedAttempts[ctx.attemptId]) {
        tabAttemptId = ctx.attemptId;
      }
    }
  } catch (_) {}

  const ids = Object.keys(cachedAttempts).sort((a, b) =>
    (cachedAttempts[b].updatedAt || "").localeCompare(cachedAttempts[a].updatedAt || "")
  );

  if (!selectedAttemptId || !cachedAttempts[selectedAttemptId]) {
    selectedAttemptId =
      tabAttemptId ||
      (storage.activeAttemptId && cachedAttempts[storage.activeAttemptId]
        ? storage.activeAttemptId
        : ids[0] || null);
  }

  renderAttemptSelector(ids);
  renderSelectedAttempt();
}

function renderAttemptSelector(ids) {
  const sel = document.getElementById("attemptSelect");
  sel.innerHTML = "";

  if (!ids.length) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "(brak zapisanych podejść)";
    sel.appendChild(opt);
    return;
  }

  ids.forEach((id) => {
    const att = cachedAttempts[id];
    const count = Object.keys(att.questions || {}).length;
    const total = att.totalExpected ? `/${att.totalExpected}` : "";
    const statusMark = att.finished ? "✓ " : "";
    const opt = document.createElement("option");
    opt.value = id;
    opt.textContent = `${statusMark}${att.title || "Quiz"} [#${id}] (${count}${total})`;
    if (id === selectedAttemptId) opt.selected = true;
    sel.appendChild(opt);
  });
}

function renderSelectedAttempt() {
  const att = selectedAttemptId ? cachedAttempts[selectedAttemptId] : null;
  const list = att ? Fmt.getSortedQuestions(att.questions) : [];
  const answered = att ? Fmt.countAnsweredQuestions(att.questions) : 0;
  const totalTxt = att && att.totalExpected ? `/${att.totalExpected}` : "";
  document.getElementById("count").textContent = `${list.length}${totalTxt} (${answered} odp.)`;

  const listEl = document.getElementById("questionList");
  listEl.innerHTML = "";

  if (!list.length) {
    const empty = document.createElement("div");
    empty.style.cssText = "font-size:11px;color:#8b9bb4;padding:4px 2px;";
    empty.textContent = "Otwórz test, aby zapisać pytania i odpowiedzi.";
    listEl.appendChild(empty);
    return;
  }

  list.forEach((q) => {
    const row = document.createElement("div");
    row.className = "q-item";

    const label = document.createElement("span");
    label.textContent = `Pyt. ${q.number || "?"}: ${q.question}`;
    label.title = q.question;

    const copyCleanBtn = document.createElement("button");
    copyCleanBtn.type = "button";
    copyCleanBtn.className = "btn btn-secondary";
    copyCleanBtn.textContent = "Pyt.";
    copyCleanBtn.addEventListener("click", async () => {
      const text = Fmt.formatSingleQuestion(q, "clean_all", {
        includeReviewAnswer: currentSettings.includeReviewAnswer
      });
      await browser.runtime.sendMessage({ action: "COPY_TO_CLIPBOARD", text });
      setStatus(`Skopiowano Pyt. ${q.number || ""}`);
    });

    const copySelBtn = document.createElement("button");
    copySelBtn.type = "button";
    copySelBtn.className = "btn btn-success";
    copySelBtn.textContent = "Odp.";
    copySelBtn.addEventListener("click", async () => {
      const text = Fmt.formatSingleQuestion(q, "selected", {
        includeReviewAnswer: currentSettings.includeReviewAnswer
      });
      await browser.runtime.sendMessage({ action: "COPY_TO_CLIPBOARD", text });
      setStatus(`Skopiowano odp. do Pyt. ${q.number || ""}`);
    });

    row.appendChild(label);
    row.appendChild(copyCleanBtn);
    row.appendChild(copySelBtn);
    listEl.appendChild(row);
  });
}

async function exportAttempt(mode, action) {
  const att = selectedAttemptId ? cachedAttempts[selectedAttemptId] : null;
  if (!att || !Object.keys(att.questions || {}).length) {
    setStatus("Brak zapisanych pytań.");
    return;
  }

  if (mode === "json") {
    const content = JSON.stringify(att, null, 2);
    const filename = `${Fmt.sanitizeFilename(att.title)}_podejscie_${att.attemptId}.json`;
    const res = await browser.runtime.sendMessage({
      action: "DOWNLOAD_TEXT_FILE",
      filename,
      content,
      mimeType: "application/json;charset=utf-8"
    });
    setStatus(res && res.ok ? `Pobrano JSON` : "Błąd pobierania JSON.");
    return;
  }

  const content = Fmt.formatQuizAsText(att.questions, mode, {
    includeReviewAnswer: currentSettings.includeReviewAnswer
  });

  if (action === "copy") {
    const res = await browser.runtime.sendMessage({ action: "COPY_TO_CLIPBOARD", text: content });
    setStatus(res && res.ok ? "Skopiowano do schowka." : "Błąd kopiowania.");
    return;
  }

  const suffix = mode === "selected" ? "odpowiedzi" : "pytania";
  const filename = `${Fmt.sanitizeFilename(att.title)}_podejscie_${att.attemptId}_${suffix}.txt`;

  const res = await browser.runtime.sendMessage({
    action: "DOWNLOAD_TEXT_FILE",
    filename,
    content
  });

  setStatus(res && res.ok ? `Pobrano: ${filename}` : "Błąd pobierania pliku.");
}

document.querySelectorAll("#quickGradePills .grade-pill").forEach((pill) => {
  pill.addEventListener("click", async () => {
    const grade = pill.dataset.grade;
    const spec = Fmt.getGradeSpec(grade);
    await persistSettings({ targetGrade: spec.grade });
    setStatus(`Docelowa ocena: ${spec.grade} (${spec.label})`);
  });
});

document.getElementById("autoDlSwitch").addEventListener("change", async (e) => {
  await persistSettings({ autoDownloadOnFinish: e.target.checked });
  setStatus(e.target.checked ? "Auto-pobieranie: WŁ." : "Auto-pobieranie: WYŁ.");
});

document.getElementById("masterSwitch").addEventListener("change", async (e) => {
  await persistSettings({ geminiMasterEnabled: e.target.checked });
  setStatus(e.target.checked ? "Gemini: WŁ." : "Gemini: WYŁ.");
});

document.getElementById("saveKeyBtn").addEventListener("click", async () => {
  const key = document.getElementById("quickApiKey").value.trim();
  await persistSettings({ geminiApiKey: key });
  setStatus(key ? "Zapisano klucz API." : "Wyczyszczono klucz API.");
});

document.getElementById("quickModel").addEventListener("change", async (e) => {
  await persistSettings({ geminiModel: e.target.value });
  setStatus(`Model: ${e.target.value}`);
});

document.getElementById("refreshModelsBtn").addEventListener("click", async () => {
  const key = document.getElementById("quickApiKey").value.trim();
  if (!key) return setStatus("Najpierw wklej klucz API.");
  setStatus("Pobieranie modeli...");
  const res = await browser.runtime.sendMessage({ action: "LIST_GEMINI_MODELS", apiKey: key });
  if (res && res.ok) {
    await persistSettings({ geminiApiKey: key, fetchedGeminiModels: res.models });
    setStatus(`Pobrano ${res.models.length} modeli.`);
  } else {
    setStatus(`Błąd: ${(res && res.error) || "?"}`);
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
      window.close();
      return;
    }
  } catch (_) {}
  await browser.tabs.create({ url: gameUrl });
  window.close();
});

document.getElementById("openOptionsBtn").addEventListener("click", () => {
  browser.runtime.openOptionsPage();
});

document.getElementById("attemptSelect").addEventListener("change", (e) => {
  selectedAttemptId = e.target.value || null;
  renderSelectedAttempt();
});

document.getElementById("copySelectedBtn").addEventListener("click", () => exportAttempt("selected", "copy"));
document.getElementById("downloadSelectedBtn").addEventListener("click", () => exportAttempt("selected", "download"));
document.getElementById("copyAllBtn").addEventListener("click", () => exportAttempt("clean_all", "copy"));
document.getElementById("downloadAllBtn").addEventListener("click", () => exportAttempt("clean_all", "download"));
document.getElementById("downloadJsonBtn").addEventListener("click", () => exportAttempt("json", "download"));

document.getElementById("clearBtn").addEventListener("click", async () => {
  if (!selectedAttemptId) return;
  delete cachedAttempts[selectedAttemptId];
  selectedAttemptId = null;
  await browser.storage.local.set({ attempts: cachedAttempts });
  await loadState();
  setStatus("Usunięto podejście.");
});

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.attempts || changes.settings || changes.lastGeminiStatus) {
    loadState();
  }
});

loadState();
