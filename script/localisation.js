(function () {
  "use strict";

  const CSV_URL = "data/localisation.csv";
  const STORAGE_KEY = "diriyah2-language";
  const languages = new Set(["en", "ar", "ur"]);
  let currentLanguage = "en";
  let englishToTranslation = new Map();
  let translationToEnglish = new Map();
  let observer = null;
  const originalAttributes = new WeakMap();

  function parseCsv(text) {
    const rows = [];
    let row = [], field = "", quoted = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quoted) {
        if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
        else if (ch === '"') quoted = false;
        else field += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ",") { row.push(field); field = ""; }
      else if (ch === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
      else if (ch !== "\r") field += ch;
    }
    if (field.length || row.length) { row.push(field); rows.push(row); }
    const headers = rows.shift() || [];
    return rows.filter(r => r.length && r[0]).map(r =>
      Object.fromEntries(headers.map((h, i) => [h, r[i] || ""]))
    );
  }

  function excluded(node) {
    const el = node.parentElement;
    return !el || Boolean(el.closest(
      "#map, #destinationPickerList, #contractorFilterOptions, " +
      "#destinationTypeFilterOptions, #mobileHeaderDestination, " +
      ".destination-name, .contractor-name, .road-name, .leaflet-popup"
    ));
  }

  function translateTextNode(node) {
    if (excluded(node)) return;
    const value = node.nodeValue;
    const trimmed = value.trim();
    if (!trimmed) return;
    const leading = value.match(/^\s*/)?.[0] || "";
    const trailing = value.match(/\s*$/)?.[0] || "";
    let translated = englishToTranslation.get(trimmed);
    if (!translated) {
      const english = translationToEnglish.get(trimmed);
      if (english) translated = english;
    }
    if (translated && translated !== trimmed) {
      node.nodeValue = leading + translated + trailing;
    }
  }

  function translateAttribute(el, name) {
    if (el.closest("#map, #destinationPickerList, #contractorFilterOptions, #destinationTypeFilterOptions")) return;
    let originals = originalAttributes.get(el);
    if (!originals) { originals = new Map(); originalAttributes.set(el, originals); }
    const value = el.getAttribute(name);
    if (value == null) return;
    if (!originals.has(name)) originals.set(name, value);
    const original = originals.get(name);
    const translated = englishToTranslation.get(original.trim());
    el.setAttribute(name, translated ? translated : original);
  }

  function translateElement(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    nodes.forEach(translateTextNode);
    const elements = root.nodeType === Node.ELEMENT_NODE
      ? [root, ...root.querySelectorAll("*")]
      : [];
    elements.forEach(el => ["placeholder", "title", "aria-label"].forEach(a => translateAttribute(el, a)));
  }

  function applyLanguage(language) {
    currentLanguage = languages.has(language) ? language : "en";
    englishToTranslation = new Map();
    translationToEnglish = new Map();
    // Rebuild both directions so switching back to English restores source copy.
    rows.forEach(row => {
      const value = row[currentLanguage] || row.en;
      if (row.en) {
        englishToTranslation.set(row.en, value);
        translationToEnglish.set(value, row.en);
      }
    });
    document.documentElement.lang = currentLanguage;
    document.documentElement.dir = currentLanguage === "en" ? "ltr" : "rtl";
    document.body.classList.toggle("locale-rtl", currentLanguage !== "en");
    const selector = document.getElementById("languageSelect");
    if (selector && selector.value !== currentLanguage) selector.value = currentLanguage;
    translateElement(document.body);
    try { localStorage.setItem(STORAGE_KEY, currentLanguage); } catch (_) {}
  }

  let rows = [];

  async function initialise() {
    const selector = document.getElementById("languageSelect");
    if (!selector) return;
    selector.addEventListener("change", () => applyLanguage(selector.value));
    try {
      const response = await fetch(CSV_URL, { cache: "no-cache" });
      if (!response.ok) throw new Error("Localisation CSV request failed: " + response.status);
      rows = parseCsv(await response.text());
      if (!rows.length) throw new Error("Localisation CSV contains no translation rows.");
      let preferred = "en";
      try {
        const saved = localStorage.getItem(STORAGE_KEY);
        if (languages.has(saved)) preferred = saved;
      } catch (_) {}
      applyLanguage(preferred);
      observer = new MutationObserver(records => {
        records.forEach(record => {
          if (record.type === "characterData") translateTextNode(record.target);
          else record.addedNodes.forEach(node => {
            if (node.nodeType === Node.TEXT_NODE) translateTextNode(node);
            else if (node.nodeType === Node.ELEMENT_NODE) translateElement(node);
          });
        });
      });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    } catch (error) {
      console.error("Application localisation could not be loaded.", error);
      selector.disabled = true;
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initialise, { once: true });
  } else {
    initialise();
  }
})();
