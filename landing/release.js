// Fills the download and extension blocks from the release config (#sauri-release) at the top of index.html.
// The HTML works on its own: the download buttons point to the latest release on GitHub and the extension
// shows «En revisión». With a real https downloadUrl the buttons download the file directly; with an empty or
// placeholder one they are disabled and read «Disponible pronto». The extension becomes «Agregar a Chrome»
// only with a real store URL. The checksum, version and file size are shown only when set and well formed.
(function () {
  // The page's language (<html lang>) picks the words this script writes: index.html is Spanish, en/index.html English.
  var en = document.documentElement.lang === "en";
  var words = en
    ? { started: "Your download has started. When it finishes, follow the ", guide: "steps to open it the first time",
        installHref: "#install", version: "Version ", versionLower: "version ", macos: "macOS 14 or later", soon: "Coming soon" }
    : { started: "Tu descarga empezó. Cuando termine, sigue los ", guide: "pasos para abrirla la primera vez",
        installHref: "#instalar", version: "Versión ", versionLower: "versión ", macos: "macOS 14 o posterior", soon: "Disponible pronto" };
  var config = {};
  try {
    var block = document.getElementById("sauri-release");
    config = JSON.parse(block ? block.textContent : "{}") || {};
  } catch (error) {
    config = {};
  }

  function realUrl(value) {
    if (typeof value !== "string" || !value.trim()) return null;
    try {
      var url = new URL(value.trim());
      var host = url.hostname.toLowerCase();
      var placeholder = /\.invalid$|\.example$|\.test$|^example\.(com|org|net)$|^localhost$/.test(host);
      return url.protocol === "https:" && !placeholder ? url.href : null;
    } catch (error) {
      return null;
    }
  }

  function text(value) {
    return typeof value === "string" ? value.trim() : "";
  }

  function each(selector, fn) {
    document.querySelectorAll(selector).forEach(fn);
  }

  function show(selector, visible) {
    each(selector, function (node) { node.hidden = !visible; });
  }

  var version = text(config.version);
  var fileSize = text(config.fileSize);
  var download = realUrl(config.downloadUrl);
  var releases = realUrl(config.releasesUrl);
  var store = realUrl(config.chromeWebStoreUrl);
  var sha = text(config.sha256).toLowerCase();

  // The Mac app.
  if (download) {
    each("[data-download-url]", function (link) {
      link.href = download;
      link.removeAttribute("aria-disabled");
      var label = link.querySelector("[data-label]");
      var ready = link.getAttribute("data-ready-label");
      if (label && ready) label.textContent = ready;
      link.addEventListener("click", function () {
        var group = link.closest("[data-download-group]");
        var note = group && group.querySelector("[data-download-note]");
        if (!note) return;
        note.innerHTML = "";
        note.append(words.started);
        var guide = document.createElement("a");
        guide.href = words.installHref;
        guide.textContent = words.guide;
        note.append(guide, ".");
      });
    });

    var meta = version ? words.version + version : "";
    if (fileSize) meta += meta ? " (" + fileSize + ")" : fileSize;
    meta += (meta ? " · " : "") + words.macos;
    each("[data-release-meta]", function (node) {
      node.textContent = meta;
      node.hidden = false;
    });
    each("[data-release-file]", function (node) {
      var file = [version ? words.versionLower + version : "", fileSize].filter(Boolean).join(", ");
      if (!file) return;
      node.textContent = ", " + file;
      node.hidden = false;
    });
    if (/^[0-9a-f]{64}$/.test(sha)) {
      each("[data-release-sha-value]", function (node) { node.textContent = sha; });
      show("[data-release-sha]", true);
    }
  } else {
    each("[data-download-url]", function (link) {
      link.removeAttribute("href");
      link.setAttribute("aria-disabled", "true");
      var label = link.querySelector("[data-label]");
      if (label) label.textContent = words.soon;
    });
    show("[data-download-badge]", false);
    show("[data-download-badge-pending]", true);
  }

  if (releases) {
    each("[data-releases-url]", function (link) {
      link.href = releases;
    });
  }

  // The Chrome extension: «En revisión» until the store listing is real, then an «Agregar a Chrome» button.
  if (store) {
    each("[data-store-url]", function (link) {
      link.href = store;
      link.rel = "noopener";
    });
    show("[data-store-ready]", true);
    show("[data-store-pending]", false);
  }
})();
