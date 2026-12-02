// Languages: the landing exists in Spanish (/sauri/) and in English (/sauri/en/). Nobody is redirected: a visitor
// whose browser prefers the other language sees a one-line hint at the top that links to it, as Apple does.
// Choosing a language in the header, following the hint or closing it is remembered, and the hint does not come back.
(function () {
  var KEY = "sauri_lang";
  var page = document.documentElement.lang === "en" ? "en" : "es";

  function remembered() {
    try { return window.localStorage.getItem(KEY); } catch (error) { return null; }
  }
  function remember(value) {
    try { window.localStorage.setItem(KEY, value); } catch (error) { /* private window: nothing to keep */ }
  }

  document.querySelectorAll("[data-lang-link]").forEach(function (link) {
    link.addEventListener("click", function () { remember(link.getAttribute("hreflang") || page); });
  });

  var hint = document.querySelector("[data-lang-hint]");
  if (!hint || remembered()) return;

  var languages = navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language || ""];
  var first = String(languages[0] || "").toLowerCase().slice(0, 2);
  // Spanish page: any browser that does not put Spanish first reads English better. English page: only Spanish first.
  var wantsOther = page === "es" ? first !== "es" && first !== "" : first === "es";
  if (!wantsOther) return;

  hint.hidden = false;
  var close = hint.querySelector("[data-lang-hint-close]");
  if (close) {
    close.addEventListener("click", function () {
      hint.hidden = true;
      remember(page);
    });
  }
})();
