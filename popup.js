const { Fmt } = window;
const $ = (id) => document.getElementById(id);

let attempts = {}, selectedId = null, settings = Fmt.DEFAULT_SETTINGS;

let toastUntil = 0;
const setStatus = (msg, ms = 0) => {
  if (ms > 0) toastUntil = Date.now() + ms;
  $("statusLine").textContent = msg;
};

function renderSettingsUi() {
  const on = Boolean(settings.geminiMasterEnabled);
  $("masterSwitch").checked = on;
  $("autoDlSwitch").checked = Boolean(settings.autoDownloadOnFinish);
  $("honestSwitch").checked = settings.honestBypass !== false;

  ["keyWrap", "gradeStrip", "modelRow"].forEach((id) => $(id).classList.toggle("disabled", !on));
  $("gradeCircleBtn").classList.toggle("disabled", !on);

  const spec = Fmt.getGradeSpec(settings.targetGrade);
  $("gradeCircleBtn").textContent = spec.grade;
  $("gradeCircleBtn").title = `Docelowa ocena ${spec.grade} (${spec.label}) — kliknij, aby zmienić`;
  document.querySelectorAll("#gradeStrip .grade-btn").forEach((b) =>
    b.classList.toggle("active", b.dataset.grade === spec.grade)
  );

  const keyEl = $("quickApiKey");
  if (document.activeElement !== keyEl) keyEl.value = settings.geminiApiKey || "";

  const sel = $("quickModel");
  sel.innerHTML = "";
  Fmt.getMergedModels(settings.fetchedGeminiModels, settings.geminiModel).forEach((m) => {
    const o = document.createElement("option");
    o.value = m.id; o.textContent = m.label;
    if (m.id === settings.geminiModel) o.selected = true;
    sel.appendChild(o);
  });

  if (Date.now() >= toastUntil) {
    if (!on) setStatus("Gemini wyłączone • tylko archiwizacja");
    else if (!settings.geminiApiKey.trim()) setStatus(`Ocena ${spec.grade} (${spec.label}) • podaj klucz API`);
    else setStatus(`Ocena ${spec.grade} (${spec.label}) • ${settings.geminiModel}`);
  }
}

function renderAttempts() {
  const ids = Object.keys(attempts).sort((a, b) => (attempts[b].updatedAt || "").localeCompare(attempts[a].updatedAt || ""));
  if (!selectedId || !attempts[selectedId]) selectedId = ids[0] || null;

  const sel = $("attemptSelect");
  sel.innerHTML = "";
  if (!ids.length) {
    const o = document.createElement("option");
    o.value = ""; o.textContent = "(brak zapisanych podejść)";
    sel.appendChild(o);
    $("countMeta").textContent = "0 pyt. • v0.0.11";
    return;
  }

  ids.forEach((id) => {
    const a = attempts[id], c = Object.keys(a.questions || {}).length;
    const o = document.createElement("option");
    o.value = id;
    o.textContent = `${a.finished ? "✓ " : ""}${a.title || "Quiz"} [#${id}] (${c}${a.totalExpected ? "/" + a.totalExpected : ""})`;
    if (id === selectedId) o.selected = true;
    sel.appendChild(o);
  });

  const cur = attempts[selectedId];
  const qCnt = Object.keys(cur?.questions || {}).length;
  const aCnt = Fmt.countAnswered(cur?.questions);
  $("countMeta").textContent = `${qCnt} pyt. (${aCnt} odp.) • v0.0.11`;
}

async function patchSettings(patch, toast) {
  const r = await browser.runtime.sendMessage({ action: "SAVE_SETTINGS", patch });
  if (r?.settings) settings = r.settings;
  renderSettingsUi();
  if (toast) setStatus(toast, 2400);
}

async function loadAll() {
  const st = await browser.storage.local.get({ attempts: {}, activeAttemptId: null, settings: Fmt.DEFAULT_SETTINGS });
  attempts = st.attempts || {};
  settings = Fmt.mergeSettings(st.settings);

  let tabAtt = null;
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (tab) {
      const ctx = await browser.tabs.sendMessage(tab.id, { action: "GET_CONTEXT" });
      if (ctx?.attemptId && attempts[ctx.attemptId]) tabAtt = ctx.attemptId;
    }
  } catch (_) {}

  if (!selectedId || !attempts[selectedId]) {
    selectedId = tabAtt || (st.activeAttemptId && attempts[st.activeAttemptId] ? st.activeAttemptId : null);
  }
  renderSettingsUi();
  renderAttempts();
}

async function runExport(mode, action) {
  const att = selectedId && attempts[selectedId];
  if (!att || !Object.keys(att.questions || {}).length) return setStatus("Brak zapisanych pytań.", 2400);

  if (mode === "json") {
    const fn = `${Fmt.sanitizeFilename(att.title)}_podejscie_${att.attemptId}.json`;
    const r = await browser.runtime.sendMessage({
      action: "DOWNLOAD_TEXT_FILE", filename: fn, content: JSON.stringify(att, null, 2), mimeType: "application/json;charset=utf-8"
    });
    return setStatus(r?.ok ? "Pobrano plik .JSON" : "Błąd pobierania JSON.", 2400);
  }

  const content = Fmt.formatQuiz(att.questions, mode, { includeReviewAnswer: settings.includeReviewAnswer });
  if (action === "copy") {
    const r = await browser.runtime.sendMessage({ action: "COPY_TO_CLIPBOARD", text: content });
    return setStatus(r?.ok ? "Skopiowano do schowka!" : "Błąd kopiowania.", 2400);
  }
  const fn = `${Fmt.sanitizeFilename(att.title)}_podejscie_${att.attemptId}_${mode === "selected" ? "odpowiedzi" : "pytania"}.txt`;
  const r = await browser.runtime.sendMessage({ action: "DOWNLOAD_TEXT_FILE", filename: fn, content });
  setStatus(r?.ok ? `Pobrano: ${fn}` : "Błąd pobierania.", 2400);
}

$("masterSwitch").addEventListener("change", (e) => patchSettings({ geminiMasterEnabled: e.target.checked }));
$("autoDlSwitch").addEventListener("change", (e) =>
  patchSettings({ autoDownloadOnFinish: e.target.checked }, e.target.checked ? "Auto-zapis: WŁ." : "Auto-zapis: WYŁ.")
);
$("honestSwitch").addEventListener("change", (e) =>
  patchSettings({ honestBypass: e.target.checked }, e.target.checked ? "Honest bypass: WŁ." : "Honest bypass: WYŁ.")
);

const saveKey = () => {
  const key = $("quickApiKey").value.trim();
  patchSettings({ geminiApiKey: key }, key ? "Zapisano klucz API." : "Usunięto klucz API.");
};
$("saveKeyBtn").addEventListener("click", saveKey);
$("quickApiKey").addEventListener("keydown", (e) => { if (e.key === "Enter") saveKey(); });

$("gradeCircleBtn").addEventListener("click", () => {
  const next = settings.targetGrade === "1" ? "6" : String(parseInt(settings.targetGrade, 10) - 1);
  patchSettings({ targetGrade: next });
});
document.querySelectorAll("#gradeStrip .grade-btn").forEach((b) =>
  b.addEventListener("click", () => patchSettings({ targetGrade: b.dataset.grade }))
);

$("quickModel").addEventListener("change", (e) => patchSettings({ geminiModel: e.target.value }));
$("refreshModelsBtn").addEventListener("click", async () => {
  const key = $("quickApiKey").value.trim();
  if (!key) return setStatus("Najpierw wklej klucz API.");
  setStatus("Pobieranie modeli…");
  const r = await browser.runtime.sendMessage({ action: "LIST_GEMINI_MODELS", apiKey: key });
  if (r?.ok) { await loadAll(); setStatus(`Pobrano ${r.models.length} modeli.`, 2400); }
  else setStatus(`Błąd: ${r?.error || "?"}`);
});

$("attemptSelect").addEventListener("change", (e) => { selectedId = e.target.value || null; renderAttempts(); });
$("copySelectedBtn").addEventListener("click", () => runExport("selected", "copy"));
$("downloadSelectedBtn").addEventListener("click", () => runExport("selected", "download"));
$("copyAllBtn").addEventListener("click", () => runExport("clean_all", "copy"));
$("downloadAllBtn").addEventListener("click", () => runExport("clean_all", "download"));
$("downloadJsonBtn").addEventListener("click", () => runExport("json", "download"));

$("clearBtn").addEventListener("click", async () => {
  if (!selectedId) return;
  await browser.runtime.sendMessage({ action: "DELETE_ATTEMPT", attemptId: selectedId });
  selectedId = null;
  await loadAll();
  setStatus("Usunięto podejście.", 2400);
});

const openOpts = () => { browser.runtime.openOptionsPage(); window.close(); };
$("openOptionsBtn").addEventListener("click", openOpts);
$("settingsIconBtn").addEventListener("click", openOpts);
$("openSpelunkyBtn").addEventListener("click", async () => {
  await browser.runtime.sendMessage({ action: "OPEN_SPELUNKY" });
  window.close();
});

browser.storage.onChanged.addListener((ch, area) => {
  if (area === "local" && (ch.attempts || ch.settings)) loadAll();
});

loadAll();
