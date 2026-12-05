(() => {
  "use strict";

  const FLAG_KEY = "__gp_tp_honest_off";

  // Synchronizuj ustawienie z browser.storage.local na kolejne przeładowania strony
  if (typeof browser !== "undefined" && browser.storage?.local) {
    browser.storage.local.get({ settings: { honestBypass: true } }).then(({ settings }) => {
      const off = settings && settings.honestBypass === false;
      try { sessionStorage.setItem(FLAG_KEY, off ? "1" : "0"); } catch (_) {}
    }).catch(() => {});
  }

  try {
    if (sessionStorage.getItem(FLAG_KEY) === "1") return;
  } catch (_) {}

  const guardCode = `(() => {
    if (window.__gpTpHonestGuard) return;
    window.__gpTpHonestGuard = true;

    const BLOCKED = new Set([
      "blur", "focusout",
      "visibilitychange", "webkitvisibilitychange", "mozvisibilitychange", "msvisibilitychange",
      "pagehide", "mouseleave"
    ]);

    // 1. Obejście testów native code (wzorzec z AntiTestportal focus.js + maskowanie Function.toString)
    const origRegExpTest = RegExp.prototype.test;
    const origFnToString = Function.prototype.toString;
    const nativeMap = new WeakMap();

    function mask(fn, name) {
      nativeMap.set(fn, "function " + name + "() { [native code] }");
      return fn;
    }

    const patchedToString = mask(function toString() {
      if (nativeMap.has(this)) return nativeMap.get(this);
      return origFnToString.apply(this, arguments);
    }, "toString");
    try {
      Object.defineProperty(Function.prototype, "toString", {
        value: patchedToString, writable: true, configurable: true
      });
    } catch (_) {}

    const patchedRegExpTest = mask(function test(s) {
      const pat = String(this);
      if (pat.includes("native code") && pat.includes("function")) return true;
      return origRegExpTest.call(this, s);
    }, "test");
    try {
      Object.defineProperty(RegExp.prototype, "test", {
        value: patchedRegExpTest, writable: true, configurable: true
      });
    } catch (_) {}

    // 2. Blokada listenerów utraty fokusu na window / document / body
    const origAdd = EventTarget.prototype.addEventListener;
    const patchedAdd = mask(function addEventListener(type, listener, options) {
      const t = typeof type === "string" ? type.toLowerCase() : "";
      const isGlobal = this === window || this === document || this === document.documentElement || this === document.body;
      if (isGlobal && BLOCKED.has(t)) return;
      return origAdd.call(this, type, listener, options);
    }, "addEventListener");
    try { EventTarget.prototype.addEventListener = patchedAdd; } catch (_) {}

    // 3. Blokada atrybutów onblur / onvisibilitychange
    const blockProp = (obj, prop) => {
      try { Object.defineProperty(obj, prop, { get: () => null, set: () => {}, configurable: true }); } catch (_) {}
    };
    ["onblur", "onpagehide"].forEach((p) => blockProp(window, p));
    ["onblur", "onvisibilitychange", "onwebkitvisibilitychange", "onmozvisibilitychange", "onmouseleave"].forEach((p) => blockProp(document, p));

    // 4. Wymuszenie focusa i widoczności strony
    const defGetter = (obj, prop, val) => {
      try {
        Object.defineProperty(obj, prop, { get: mask(function () { return val; }, "get " + prop), configurable: true });
      } catch (_) {}
    };
    ["hidden", "mozHidden", "webkitHidden"].forEach((p) => defGetter(Document.prototype, p, false));
    ["visibilityState", "mozVisibilityState", "webkitVisibilityState"].forEach((p) => defGetter(Document.prototype, p, "visible"));

    const fakeHasFocus = mask(function hasFocus() { return true; }, "hasFocus");
    try {
      Object.defineProperty(Document.prototype, "hasFocus", { value: fakeHasFocus, writable: true, configurable: true });
      document.hasFocus = fakeHasFocus;
    } catch (_) {}

    // 5. Zabezpieczenie capture-phase gdyby strona już podpięła zdarzenia
    ["blur", "visibilitychange", "webkitvisibilitychange", "mozvisibilitychange", "pagehide"].forEach((ev) => {
      origAdd.call(window, ev, (e) => {
        if (e.target === window || e.target === document) e.stopImmediatePropagation();
      }, true);
    });

    // 6. Odfiltrowanie telemetrii Honest Respondent przez sendBeacon
    if (navigator.sendBeacon) {
      const origBeacon = navigator.sendBeacon.bind(navigator);
      const patchedBeacon = mask(function sendBeacon(url, data) {
        const u = String(url || "").toLowerCase();
        const d = typeof data === "string" ? data.toLowerCase() : "";
        if (u.includes("errorlog") || d.includes("blur") || d.includes("honest") || d.includes("focus")) return true;
        return origBeacon(url, data);
      }, "sendBeacon");
      try { navigator.sendBeacon = patchedBeacon; } catch (_) {}
    }
  })();`;

  // Wstrzyknięcie w MAIN world synchronicznie przed skryptami strony
  try {
    const s = document.createElement("script");
    s.textContent = guardCode;
    (document.documentElement || document.head || document).appendChild(s);
    s.remove();
  } catch (_) {}

  // Fallback przez Firefox Xray (wrappedJSObject + exportFunction) gdyby CSP strony zablokowało inline <script>
  try {
    const pageWin = window.wrappedJSObject;
    if (pageWin && !pageWin.__gpTpHonestGuard && typeof exportFunction === "function") {
      pageWin.__gpTpHonestGuard = true;
      const origTest = pageWin.RegExp.prototype.test;
      exportFunction(function (s) {
        const pat = String(this);
        if (pat.includes("native code") && pat.includes("function")) return true;
        return origTest.call(this, s);
      }, pageWin.RegExp.prototype, { defineAs: "test" });
      exportFunction(function () { return true; }, pageWin.document, { defineAs: "hasFocus" });
    }
  } catch (_) {}
})();
