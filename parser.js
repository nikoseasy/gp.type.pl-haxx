(function (globalScope) {
  function cleanText(raw) {
    return (raw || "")
      .replace(/\u00a0/g, " ")
      .replace(/\r\n?/g, "\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n[ \t]+/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .replace(/[ \t]{2,}/g, " ")
      .trim();
  }

  function extractCleanNodeText(el) {
    if (!el) return "";
    const clone = el.cloneNode(true);

    clone.querySelectorAll("select").forEach((sel) => {
      const chosen =
        sel.selectedIndex > 0 && sel.options[sel.selectedIndex]
          ? sel.options[sel.selectedIndex].text.trim()
          : "___";
      const span = clone.ownerDocument.createTextNode(` [${chosen}] `);
      sel.replaceWith(span);
    });

    clone
      .querySelectorAll(
        ".sr-only, .accesshide, .answernumber, .specificfeedback, i.icon, img.icon, script, style"
      )
      .forEach((n) => n.remove());

    clone.querySelectorAll("br").forEach((br) => {
      br.replaceWith(clone.ownerDocument.createTextNode("\n"));
    });
    clone.querySelectorAll("p, li, tr, pre").forEach((blockEl) => {
      blockEl.appendChild(clone.ownerDocument.createTextNode("\n"));
    });

    return cleanText(clone.textContent || "");
  }

  function getPageIndexFromUrl(urlStr) {
    try {
      const u = new URL(urlStr);
      if (u.searchParams.has("page")) {
        const p = parseInt(u.searchParams.get("page"), 10);
        return Number.isNaN(p) ? 0 : p;
      }
      return 0;
    } catch (_) {
      return 0;
    }
  }

  function getContextInfoFromDoc(doc, pageUrl) {
    let params = new URLSearchParams();
    let pathname = "";
    try {
      const urlObj = new URL(pageUrl);
      params = urlObj.searchParams;
      pathname = urlObj.pathname;
    } catch (_) {}

    let attemptId = params.get("attempt") || "";
    const cmid = params.get("cmid") || params.get("id") || "";

    if (!attemptId && doc) {
      const hiddenAttempt = doc.querySelector(
        'form#frm-finishattempt input[name="attempt"], form#responseform input[name="attempt"], input[name="attempt"]'
      );
      if (hiddenAttempt && hiddenAttempt.value) {
        attemptId = hiddenAttempt.value.trim();
      }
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
    if (page === null && pathname.includes("attempt.php")) {
      page = 1;
    }

    const headingEl =
      doc &&
      (doc.querySelector("#page-header h1, .page-header-headings h1, #region-main h2") ||
        doc.querySelector("h1, h2"));
    const rawTitle = headingEl
      ? cleanText(headingEl.textContent)
      : ((doc && doc.title) || "").split("|")[0].trim();

    const bodyId = doc && doc.body ? doc.body.id : "";

    return {
      attemptId: attemptId || (cmid ? `cmid_${cmid}` : "default"),
      hasRealAttemptId: Boolean(attemptId),
      cmid,
      page,
      pageIndex: page !== null ? page - 1 : getPageIndexFromUrl(pageUrl),
      title: rawTitle || `quiz_${attemptId || cmid || "moodle"}`,
      isAttemptPage: pathname.includes("attempt.php") || bodyId === "page-mod-quiz-attempt",
      isSummaryPage: pathname.includes("summary.php") || bodyId === "page-mod-quiz-summary",
      isReviewPage: pathname.includes("review.php") || bodyId === "page-mod-quiz-review",
      isViewPage: pathname.includes("view.php") || bodyId === "page-mod-quiz-view"
    };
  }

  function parseQuestionBlock(block, ctx, sourceUrl) {
    if (!block) return null;

    const id = block.id || "";
    const qnoEl = block.querySelector(".info .qno");
    const qno = qnoEl ? cleanText(qnoEl.textContent) : "";

    const qtextEl = block.querySelector(".content .qtext");
    const questionText = qtextEl ? extractCleanNodeText(qtextEl) : "";

    if (!questionText) return null;

    const promptEl = block.querySelector(".content .ablock .prompt");
    const promptText = promptEl ? extractCleanNodeText(promptEl) : "";

    let type = "choice";
    let selectionMode = "single";
    const answers = [];
    const matchRows = [];
    const gapSelects = [];

    const answerContainer = block.querySelector(".content .answer");
    const choiceInputs = answerContainer
      ? answerContainer.querySelectorAll('input[type="radio"], input[type="checkbox"]')
      : [];

    if (choiceInputs.length > 0) {
      const hasCheckbox = Array.from(choiceInputs).some((i) => i.type === "checkbox");
      selectionMode = hasCheckbox ? "multiple" : "single";

      const directRows = Array.from(answerContainer.children).filter(
        (el) => el.querySelector && el.querySelector('input[type="radio"], input[type="checkbox"]')
      );
      const targetRows =
        directRows.length > 0
          ? directRows
          : Array.from(choiceInputs).map((inp) => inp.closest("div, p, li") || inp.parentElement);

      targetRows.forEach((row, idx) => {
        if (!row) return;
        const input = row.querySelector('input[type="radio"], input[type="checkbox"]');
        if (!input) return;

        const letterEl = row.querySelector(".answernumber");
        let letter = letterEl ? cleanText(letterEl.textContent) : "";

        const textContainer =
          row.querySelector('[data-region="answer-label"]') ||
          row.querySelector(".flex-fill") ||
          row.querySelector("label") ||
          row.querySelector(".ml-1") ||
          row;

        let text = extractCleanNodeText(textContainer);

        if (!letter) {
          const prefixMatch = text.match(/^([a-zA-Z])\.\s+([\s\S]*)$/);
          if (prefixMatch) {
            letter = `${prefixMatch[1].toLowerCase()}.`;
            text = prefixMatch[2].trim();
          } else {
            letter = `${String.fromCharCode(97 + (idx % 26))}.`;
          }
        } else {
          letter = letter.toLowerCase();
          if (!letter.endsWith(".")) letter += ".";
        }

        const isChecked = Boolean(input.checked || input.hasAttribute("checked"));

        if (text) {
          answers.push({
            index: answers.length,
            inputId: input.id || "",
            letter,
            text,
            checked: isChecked
          });
        }
      });
    } else if (block.classList.contains("match") && answerContainer) {
      type = "match";
      answerContainer.querySelectorAll("tr").forEach((tr, rowIdx) => {
        const left = tr.querySelector(".text");
        const select = tr.querySelector("select");
        if (!left || !select) return;

        const promptLeft = extractCleanNodeText(left);
        const options = Array.from(select.options)
          .filter((o) => o.value && o.value !== "0")
          .map((o) => cleanText(o.textContent));

        const chosenOpt = select.options[select.selectedIndex] || select.querySelector("option[selected]");
        const chosen = chosenOpt && chosenOpt.value && chosenOpt.value !== "0" ? cleanText(chosenOpt.textContent) : "";

        matchRows.push({
          rowIndex: rowIdx,
          prompt: promptLeft,
          options,
          selected: chosen
        });

        answers.push({
          letter: "",
          text: `${promptLeft} => ${chosen || "(brak wyboru)"}`,
          checked: Boolean(chosen)
        });
      });
    } else if (block.classList.contains("gapselect")) {
      type = "gapselect";
      const selects = block.querySelectorAll(".qtext select");
      selects.forEach((sel, idx) => {
        const options = Array.from(sel.options)
          .filter((o) => o.value && o.value !== "0")
          .map((o) => cleanText(o.textContent));
        const opt = sel.options[sel.selectedIndex] || sel.querySelector("option[selected]");
        const val = opt && opt.value && opt.value !== "0" ? cleanText(opt.textContent) : "";

        gapSelects.push({
          gapIndex: idx,
          options,
          selected: val
        });

        if (val) {
          answers.push({
            letter: "",
            text: `Luka ${idx + 1}: ${val}`,
            checked: true
          });
        }
      });
    } else if (block.classList.contains("ddwtos")) {
      type = "ddwtos";
      const placeInputs = block.querySelectorAll("input.placeinput");
      placeInputs.forEach((inp, idx) => {
        const choiceNum = inp.value || inp.getAttribute("value");
        if (choiceNum && choiceNum !== "0") {
          const choiceEl = block.querySelector(`.draghome.choice${choiceNum}`);
          const text = choiceEl ? cleanText(choiceEl.textContent) : `Wybór #${choiceNum}`;
          answers.push({
            letter: "",
            text: `Luka ${idx + 1}: ${text}`,
            checked: true
          });
        }
      });
    } else if (
      block.classList.contains("essay") ||
      (answerContainer && answerContainer.querySelector("textarea, [contenteditable='true']"))
    ) {
      type = "text";
      const editable = block.querySelector(".answer [contenteditable='true']");
      const textarea = block.querySelector(".answer textarea");
      const val = editable
        ? extractCleanNodeText(editable)
        : textarea
        ? cleanText(textarea.value || textarea.textContent || "")
        : "";
      if (val) {
        answers.push({ letter: "", text: val, checked: true });
      }
    } else if (answerContainer) {
      const textInput = answerContainer.querySelector('input[type="text"], input[type="number"]');
      if (textInput) {
        type = "text";
        const val = cleanText(textInput.value || textInput.getAttribute("value") || "");
        if (val) {
          answers.push({ letter: "", text: val, checked: true });
        }
      }
    }

    let rightAnswer = "";
    const rightAnsEl = block.querySelector(".outcome .rightanswer");
    if (rightAnsEl) {
      rightAnswer = cleanText(rightAnsEl.textContent);
    }

    let reviewState = "";
    if (block.classList.contains("correct")) reviewState = "correct";
    else if (block.classList.contains("partiallycorrect")) reviewState = "partiallycorrect";
    else if (block.classList.contains("incorrect")) reviewState = "incorrect";

    const key = id || `q_${qno || "x"}_${questionText.slice(0, 32)}`;

    return {
      key,
      blockId: id,
      number: qno,
      page: ctx.page,
      type,
      selectionMode,
      prompt: promptText,
      question: questionText,
      answers,
      matchRows,
      gapSelects,
      rightAnswer,
      reviewState,
      url: sourceUrl,
      updatedAt: new Date().toISOString()
    };
  }

  function parseQuestionsFromDoc(doc, pageUrl) {
    const ctx = getContextInfoFromDoc(doc, pageUrl);
    const blocks = doc ? doc.querySelectorAll(".que") : [];
    const items = [];
    blocks.forEach((block) => {
      const parsed = parseQuestionBlock(block, ctx, pageUrl);
      if (parsed) items.push(parsed);
    });
    return { ctx, items };
  }

  function parseQuizMapFromDoc(doc, baseUrl) {
    const totalQuestionNumbers = new Set();
    const pageUrlsByNumber = {};
    const uniquePagesByIndex = {};

    if (!doc) {
      return {
        totalQuestions: 0,
        questionNumbers: [],
        pageUrlsByNumber,
        uniquePagesByIndex
      };
    }

    doc.querySelectorAll("#mod_quiz_navblock .qnbutton, .qn_buttons .qnbutton").forEach((btn) => {
      const clone = btn.cloneNode(true);
      clone.querySelectorAll(".accesshide, .sr-only, .thispageholder, .trafficlight").forEach((n) => n.remove());
      const numMatch = cleanText(clone.textContent).match(/\d+/);
      const qnum = numMatch ? numMatch[0] : "";

      if (qnum) totalQuestionNumbers.add(qnum);

      const href = btn.getAttribute("href");
      if (href && href.includes("attempt.php")) {
        try {
          const abs = new URL(href, baseUrl);
          abs.hash = "";
          const cleanHref = abs.toString();
          const pIdx = getPageIndexFromUrl(cleanHref);
          uniquePagesByIndex[pIdx] = cleanHref;
          if (qnum) pageUrlsByNumber[qnum] = cleanHref;
        } catch (_) {}
      }
    });

    const summaryTable =
      doc.querySelector("table.quizsummaryofattempt") ||
      doc.querySelector("#page-mod-quiz-summary table.generaltable") ||
      doc.querySelector("#region-main table.generaltable");

    if (summaryTable) {
      summaryTable.querySelectorAll("tbody tr").forEach((tr) => {
        const firstCell = tr.querySelector("td, th");
        if (!firstCell) return;
        const numMatch = cleanText(firstCell.textContent).match(/\d+/);
        if (!numMatch) return;
        const qnum = numMatch[0];
        totalQuestionNumbers.add(qnum);

        const link = tr.querySelector('a[href*="attempt.php"]');
        if (link) {
          try {
            const abs = new URL(link.getAttribute("href"), baseUrl);
            abs.hash = "";
            const cleanHref = abs.toString();
            const pIdx = getPageIndexFromUrl(cleanHref);
            uniquePagesByIndex[pIdx] = cleanHref;
            pageUrlsByNumber[qnum] = cleanHref;
          } catch (_) {}
        }
      });
    }

    const sortedNumbers = Array.from(totalQuestionNumbers).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));

    return {
      totalQuestions: sortedNumbers.length,
      questionNumbers: sortedNumbers,
      pageUrlsByNumber,
      uniquePagesByIndex
    };
  }

  globalScope.MoodleRipperParser = {
    cleanText,
    extractCleanNodeText,
    getPageIndexFromUrl,
    getContextInfoFromDoc,
    parseQuestionBlock,
    parseQuestionsFromDoc,
    parseQuizMapFromDoc
  };
})(typeof window !== "undefined" ? window : globalThis);
