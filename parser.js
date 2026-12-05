(function (G) {
  const CHOICE_SEL = 'input[type="radio"]:not([value="-1"]), input[type="checkbox"]';

  const cleanText = (raw) =>
    (raw || "").replace(/[\u200B-\u200D\uFEFF]/g, "").replace(/\u00a0/g, " ").replace(/\r\n?/g, "\n")
      .replace(/[ \t]+\n/g, "\n").replace(/\n[ \t]+/g, "\n")
      .replace(/\n{3,}/g, "\n\n").replace(/[ \t]{2,}/g, " ").trim();

  function extractText(el) {
    if (!el) return "";
    const c = el.cloneNode(true);
    c.querySelectorAll("select").forEach((s) => {
      const t = s.selectedIndex > 0 && s.options[s.selectedIndex] ? s.options[s.selectedIndex].text.trim() : "___";
      s.replaceWith(c.ownerDocument.createTextNode(` [${t}] `));
    });
    c.querySelectorAll(".sr-only,.accesshide,.answernumber,.specificfeedback,i.icon,img.icon,script,style").forEach((n) => n.remove());
    c.querySelectorAll("br").forEach((b) => b.replaceWith(c.ownerDocument.createTextNode("\n")));
    c.querySelectorAll("p,li,tr,pre").forEach((b) => b.appendChild(c.ownerDocument.createTextNode("\n")));
    return cleanText(c.textContent);
  }

  function getChoiceRows(container) {
    if (!container) return [];
    const direct = Array.from(container.children).filter((el) =>
      !el.classList.contains("qtype_multichoice_clearchoice") &&
      !el.classList.contains("sr-only") &&
      el.querySelector && el.querySelector(CHOICE_SEL)
    );
    if (direct.length) return direct;
    const seen = new Set();
    return Array.from(container.querySelectorAll(CHOICE_SEL))
      .map((inp) => inp.closest(".r0,.r1,div,p,li") || inp.parentElement)
      .filter((r) => r && !r.classList.contains("qtype_multichoice_clearchoice") && !seen.has(r) && seen.add(r));
  }

  function getPageIndex(urlStr) {
    try {
      const p = parseInt(new URL(urlStr).searchParams.get("page"), 10);
      return Number.isNaN(p) ? 0 : p;
    } catch (_) { return 0; }
  }

  function getContext(doc, url) {
    let params = new URLSearchParams(), path = "";
    try { const u = new URL(url); params = u.searchParams; path = u.pathname; } catch (_) {}

    let attemptId = params.get("attempt") || "";
    const cmid = params.get("cmid") || params.get("id") || "";
    if (!attemptId && doc) {
      const h = doc.querySelector('form#frm-finishattempt input[name="attempt"],form#responseform input[name="attempt"],input[name="attempt"]');
      if (h && h.value) attemptId = h.value.trim();
    }

    let page = null;
    if (params.has("page")) {
      const p = parseInt(params.get("page"), 10);
      if (!Number.isNaN(p)) page = p + 1;
    }
    if (page === null && doc && doc.title) {
      const m = doc.title.match(/strona\s+(\d+)/i);
      if (m) page = parseInt(m[1], 10);
    }
    if (page === null && path.includes("attempt.php")) page = 1;

    const hEl = doc && doc.querySelector("#page-header h1,.page-header-headings h1,#region-main h2,h1,h2");
    const title = (hEl ? cleanText(hEl.textContent) : ((doc && doc.title) || "").split("|")[0].trim()) || `quiz_${attemptId || cmid || "moodle"}`;
    const bid = doc && doc.body ? doc.body.id : "";

    return {
      attemptId: attemptId || (cmid ? `cmid_${cmid}` : "default"),
      cmid, page,
      pageIndex: page !== null ? page - 1 : getPageIndex(url),
      title,
      isAttempt: path.includes("attempt.php") || bid === "page-mod-quiz-attempt",
      isSummary: path.includes("summary.php") || bid === "page-mod-quiz-summary",
      isReview: path.includes("review.php") || bid === "page-mod-quiz-review",
      isView: path.includes("view.php") || bid === "page-mod-quiz-view"
    };
  }

  function parseBlock(block, ctx, url) {
    if (!block) return null;
    const qno = cleanText(block.querySelector(".info .qno")?.textContent);
    const question = extractText(block.querySelector(".content .qtext"));
    if (!question) return null;

    const prompt = extractText(block.querySelector(".content .ablock .prompt"));
    const ansBox = block.querySelector(".content .answer");
    const rows = getChoiceRows(ansBox);

    let type = "choice", selectionMode = "single";
    const answers = [], matchRows = [], gapSelects = [];

    if (rows.length) {
      selectionMode = rows.some((r) => r.querySelector('input[type="checkbox"]')) ? "multiple" : "single";
      rows.forEach((row, idx) => {
        const inp = row.querySelector(CHOICE_SEL);
        if (!inp) return;
        let letter = cleanText(row.querySelector(".answernumber")?.textContent).toLowerCase();
        const labelEl = row.querySelector('[data-region="answer-label"],.flex-fill,label,.ml-1') || row;
        let text = extractText(labelEl);
        if (!letter) {
          const m = text.match(/^([a-zA-Z])\.\s+([\s\S]*)$/);
          if (m) { letter = `${m[1].toLowerCase()}.`; text = m[2].trim(); }
          else letter = `${String.fromCharCode(97 + (idx % 26))}.`;
        } else if (!letter.endsWith(".")) letter += ".";

        if (text) {
          answers.push({ index: answers.length, letter, text, checked: Boolean(inp.checked || inp.hasAttribute("checked")) });
        }
      });
    } else if (block.classList.contains("match") && ansBox) {
      type = "match";
      ansBox.querySelectorAll("tr").forEach((tr, rowIndex) => {
        const left = tr.querySelector(".text"), sel = tr.querySelector("select");
        if (!left || !sel) return;
        const pLeft = extractText(left);
        const options = Array.from(sel.options).filter((o) => o.value && o.value !== "0").map((o) => cleanText(o.textContent));
        const opt = sel.options[sel.selectedIndex] || sel.querySelector("option[selected]");
        const chosen = opt && opt.value && opt.value !== "0" ? cleanText(opt.textContent) : "";
        matchRows.push({ rowIndex, prompt: pLeft, options, selected: chosen });
        answers.push({ letter: "", text: `${pLeft} => ${chosen || "(brak wyboru)"}`, checked: Boolean(chosen) });
      });
    } else if (block.classList.contains("gapselect")) {
      type = "gapselect";
      block.querySelectorAll(".qtext select").forEach((sel, gapIndex) => {
        const options = Array.from(sel.options).filter((o) => o.value && o.value !== "0").map((o) => cleanText(o.textContent));
        const opt = sel.options[sel.selectedIndex] || sel.querySelector("option[selected]");
        const val = opt && opt.value && opt.value !== "0" ? cleanText(opt.textContent) : "";
        gapSelects.push({ gapIndex, options, selected: val });
        if (val) answers.push({ letter: "", text: `Luka ${gapIndex + 1}: ${val}`, checked: true });
      });
    } else if (block.classList.contains("ddwtos")) {
      type = "ddwtos";
      block.querySelectorAll("input.placeinput").forEach((inp, i) => {
        const v = inp.value || inp.getAttribute("value");
        if (v && v !== "0") {
          const el = block.querySelector(`.draghome.choice${v}`);
          answers.push({ letter: "", text: `Luka ${i + 1}: ${el ? cleanText(el.textContent) : `#${v}`}`, checked: true });
        }
      });
    } else if (ansBox) {
      const ed = ansBox.querySelector("[contenteditable='true']");
      const inp = ansBox.querySelector('textarea,input[type="text"],input[type="number"]');
      if (ed || inp) {
        type = "text";
        const val = ed ? extractText(ed) : cleanText(inp.value || inp.getAttribute("value") || inp.textContent);
        if (val) answers.push({ letter: "", text: val, checked: true });
      }
    }

    const rightAnswer = cleanText(block.querySelector(".outcome .rightanswer")?.textContent);
    const reviewState = block.classList.contains("correct") ? "correct"
      : block.classList.contains("partiallycorrect") ? "partiallycorrect"
      : block.classList.contains("incorrect") ? "incorrect" : "";

    return {
      key: block.id || `q_${qno || "x"}_${question.slice(0, 32)}`,
      number: qno, page: ctx.page, type, selectionMode,
      prompt, question, answers, matchRows, gapSelects,
      rightAnswer, reviewState, url, updatedAt: new Date().toISOString()
    };
  }

  function parseDoc(doc, url) {
    const ctx = getContext(doc, url);
    const items = [];
    (doc ? doc.querySelectorAll(".que") : []).forEach((b) => {
      const p = parseBlock(b, ctx, url);
      if (p) items.push(p);
    });
    return { ctx, items };
  }

  function parseQuizMap(doc, baseUrl) {
    const nums = new Set(), pageUrlsByNumber = {};
    if (!doc) return { totalQuestions: 0, questionNumbers: [], pageUrlsByNumber };

    const record = (qnum, href) => {
      if (qnum) nums.add(qnum);
      if (href && href.includes("attempt.php")) {
        try {
          const abs = new URL(href, baseUrl);
          abs.hash = "";
          if (qnum) pageUrlsByNumber[qnum] = abs.toString();
        } catch (_) {}
      }
    };

    doc.querySelectorAll("#mod_quiz_navblock .qnbutton,.qn_buttons .qnbutton").forEach((btn) => {
      const c = btn.cloneNode(true);
      c.querySelectorAll(".accesshide,.sr-only,.thispageholder,.trafficlight").forEach((n) => n.remove());
      const m = cleanText(c.textContent).match(/\d+/);
      record(m ? m[0] : "", btn.getAttribute("href"));
    });

    const tbl = doc.querySelector("table.quizsummaryofattempt,#page-mod-quiz-summary table.generaltable,#region-main table.generaltable");
    if (tbl) {
      tbl.querySelectorAll("tbody tr").forEach((tr) => {
        const m = cleanText(tr.querySelector("td,th")?.textContent).match(/\d+/);
        if (m) record(m[0], tr.querySelector('a[href*="attempt.php"]')?.getAttribute("href"));
      });
    }

    const sorted = Array.from(nums).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    return { totalQuestions: sorted.length, questionNumbers: sorted, pageUrlsByNumber };
  }

  G.Parser = { CHOICE_SEL, cleanText, getChoiceRows, getPageIndex, getContext, parseBlock, parseDoc, parseQuizMap };
})(typeof window !== "undefined" ? window : globalThis);
