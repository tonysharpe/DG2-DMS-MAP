(function () {
  "use strict";
  const CSV_URL = "data/localisation.csv";
  const STORAGE_KEY = "diriyah2-language";
  const supported = new Set(["en", "ar", "ur"]);
  const originalText = new WeakMap();
  const originalAttributes = new WeakMap();
  let rows = [];
  let activeLanguage = "en";

  function parseCsv(text) {
    const records = [];
    let record = [], value = "", quoted = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quoted) {
        if (ch === '"' && text[i + 1] === '"') { value += '"'; i++; }
        else if (ch === '"') quoted = false;
        else value += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ",") { record.push(value); value = ""; }
      else if (ch === "\n") { record.push(value); records.push(record); record = []; value = ""; }
      else if (ch !== "\r") value += ch;
    }
    if (value.length || record.length) { record.push(value); records.push(record); }
    const headers = records.shift() || [];
    return records.filter(r => r[0]).map(r =>
      Object.fromEntries(headers.map((h, i) => [h, r[i] || ""]))
    );
  }

  function translateDynamicText(english) {
    const match = english.match(/^(\d+) matching destination\(s\)(.*)$/);
    if (match) {
      const count = match[1];
      let remainder = match[2] || "";
      let filterCount = null;
      const filterMatch = remainder.match(/^ with (\d+) filter\(s\) applied(.*)$/);
      if (filterMatch) {
        filterCount = filterMatch[1];
        remainder = filterMatch[2] || "";
      }
      const retained = remainder.includes("Current selection retained");
      const row = rows.find(item => item.key === "destination.matching_count");
      if (!row) return null;
      if (activeLanguage === "ar") {
        return "عدد الوجهات المطابقة: " + count +
          (filterCount ? " (عوامل التصفية المطبقة: " + filterCount + ")" : "") +
          (retained ? ". تم الإبقاء على الوجهة المحددة." : ".");
      }
      if (activeLanguage === "ur") {
        return "مطابقت رکھنے والی منزلیں: " + count +
          (filterCount ? " (لاگو فلٹرز: " + filterCount + ")" : "") +
          (retained ? "۔ موجودہ انتخاب برقرار رکھا گیا۔" : "۔");
      }
      return english;
    }

    const filterMatch = english.match(/^(\d+) filter\(s\) applied$/);
    if (filterMatch) {
      const row = rows.find(item => item.key === "destination.filter_count");
      return row ? (row[activeLanguage] || row.en).replace("{count}", filterMatch[1]) : null;
    }
    return null;
  }

  function translationForEnglish(english) {
    const dynamic = translateDynamicText(english);
    if (dynamic) return dynamic;
    const row = rows.find(item => item.en === english);
    return row ? (row[activeLanguage] || row.en) : english;
  }

  function isDynamicName(node) {
    const parent = node.parentElement;
    return !parent || Boolean(parent.closest(
      "#destinationPickerList, #contractorFilterOptions, #destinationTypeFilterOptions, " +
      ".destination-name, .contractor-name, .road-name, .leaflet-popup"
    ));
  }

  function translateTextNode(node) {
    if (isDynamicName(node)) return;
    let state = originalText.get(node);
    if (!state || node.nodeValue !== state.lastApplied) {
      state = { original: node.nodeValue, lastApplied: null };
      originalText.set(node, state);
    }
    const original = state.original;
    const trimmed = original.trim();
    if (!trimmed) return;
    const leading = original.match(/^\s*/)?.[0] || "";
    const trailing = original.match(/\s*$/)?.[0] || "";
    const translated = translationForEnglish(trimmed);
    const next = leading + translated + trailing;
    if (node.nodeValue !== next) node.nodeValue = next;
    state.lastApplied = next;
  }

  function translateAttribute(element, name) {
    if (element.closest("#destinationPickerList, #contractorFilterOptions, #destinationTypeFilterOptions")) return;
    let originals = originalAttributes.get(element);
    if (!originals) { originals = new Map(); originalAttributes.set(element, originals); }
    if (!originals.has(name)) originals.set(name, element.getAttribute(name));
    const original = originals.get(name);
    if (original == null) return;
    const translated = translationForEnglish(original.trim());
    if (element.getAttribute(name) !== translated) element.setAttribute(name, translated);
  }

  function translateSubtree(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    nodes.forEach(translateTextNode);
    const elements = root.nodeType === Node.ELEMENT_NODE ? [root, ...root.querySelectorAll("*")] : [];
    elements.forEach(element => ["placeholder", "title", "aria-label"].forEach(name => translateAttribute(element, name)));
  }

  function applyLanguage(language) {
    activeLanguage = supported.has(language) ? language : "en";
    document.documentElement.lang = activeLanguage;
    document.documentElement.dir = activeLanguage === "en" ? "ltr" : "rtl";
    document.body.classList.toggle("locale-rtl", activeLanguage !== "en");
    translateSubtree(document.body);
    try { localStorage.setItem(STORAGE_KEY, activeLanguage); } catch (_) {}
  }

  async function initialise() {
    const selector = document.getElementById("languageSelect");
    if (!selector) return;
    selector.addEventListener("change", () => applyLanguage(selector.value));
    try {
      const response = await fetch(CSV_URL, { cache: "no-cache" });
      if (!response.ok) throw new Error("Localisation CSV request failed: " + response.status);
      rows = parseCsv(await response.text());
      if (!rows.length) throw new Error("Localisation CSV contains no rows.");
      let saved = "en";
      try {
        const stored = localStorage.getItem(STORAGE_KEY);
        if (supported.has(stored)) saved = stored;
      } catch (_) {}
      selector.value = saved;
      applyLanguage(saved);
      const observer = new MutationObserver(records => {
        records.forEach(record => {
          if (record.type === "characterData") translateTextNode(record.target);
          else record.addedNodes.forEach(node => {
            if (node.nodeType === Node.TEXT_NODE) translateTextNode(node);
            else if (node.nodeType === Node.ELEMENT_NODE) translateSubtree(node);
          });
        });
      });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    } catch (error) {
      console.error("Application localisation could not be loaded.", error);
      selector.disabled = true;
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initialise, { once: true });
  else initialise();
})();