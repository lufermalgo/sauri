// Fills the download and extension blocks from the release config (#sauri-release) at the top of index.html.
// The HTML works on its own: the Mac download buttons point to the latest release on GitHub and the extension
// shows «En revisión». With a real https downloadUrl the buttons download the file directly; with an empty or
// placeholder one they are disabled and read «Disponible pronto». The extension becomes «Agregar a Chrome»
// only with a real store URL. The checksum, version and file size are shown only when set and well formed.
// Windows and Linux read their own entry ("windows", "linux"); without a real https downloadUrl they stay
// «Próximamente», with no link at all. The system switches (download and first-use guide) start on the
// visitor's own system and stay in step with each other.
(function () {
  var PLATFORMS = ["mac", "windows", "linux"];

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

  // The Mac keeps the top-level keys (version, downloadUrl, fileSize, sha256); other systems have their own entry.
  function platformRelease(config, id) {
    var entry = id === "mac" ? config : config && config[id];
    if (!entry || typeof entry !== "object") entry = {};
    var sha = text(entry.sha256).toLowerCase();
    var downloadUrl = realUrl(entry.downloadUrl);
    return {
      id: id,
      ready: Boolean(downloadUrl),
      downloadUrl: downloadUrl,
      version: text(entry.version),
      fileSize: text(entry.fileSize),
      sha256: /^[0-9a-f]{64}$/.test(sha) ? sha : ""
    };
  }

  // The visitor's desktop system, or null for phones, tablets, ChromeOS and anything unknown.
  function detectPlatform(nav) {
    if (!nav) return null;
    var hint = text(nav.userAgentData && nav.userAgentData.platform) || text(nav.platform);
    var agent = text(nav.userAgent);
    if (/android|iphone|ipad|ipod|\bios\b|cros|chrome ?os/i.test(hint + " " + agent)) return null;
    if (/^mac/i.test(hint)) return nav.maxTouchPoints > 1 ? null : "mac";
    if (/^win/i.test(hint)) return "windows";
    if (/linux/i.test(hint)) return "linux";
    return null;
  }

  var api = { PLATFORMS: PLATFORMS, realUrl: realUrl, platformRelease: platformRelease, detectPlatform: detectPlatform };
  if (typeof module === "object" && module.exports) module.exports = api;
  if (typeof document === "undefined") return;

  // The page's language (<html lang>) picks the words this script writes: index.html is Spanish, en/index.html English.
  var en = document.documentElement.lang === "en";
  var words = en
    ? { started: "Your download has started. When it finishes, follow the ", guide: "steps to open it the first time",
        installHref: "#install", version: "Version ", versionLower: "version ", macos: "macOS 14 or later",
        soon: "Coming soon", available: "Available", comingSoon: "Coming soon" }
    : { started: "Tu descarga empezó. Cuando termine, sigue los ", guide: "pasos para abrirla la primera vez",
        installHref: "#instalar", version: "Versión ", versionLower: "versión ", macos: "macOS 14 o posterior",
        soon: "Disponible pronto", available: "Disponible", comingSoon: "Próximamente" };
  var config = {};
  try {
    var block = document.getElementById("sauri-release");
    config = JSON.parse(block ? block.textContent : "{}") || {};
  } catch (error) {
    config = {};
  }

  function each(selector, fn, scope) {
    (scope || document).querySelectorAll(selector).forEach(fn);
  }

  function show(selector, visible, scope) {
    each(selector, function (node) { node.hidden = !visible; }, scope);
  }

  function fileLabel(release) {
    return [release.version ? words.versionLower + release.version : "", release.fileSize].filter(Boolean).join(", ");
  }

  // After a click on a download, the note under the button points to the first-use guide.
  function noteOnClick(link) {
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
  }

  var mac = platformRelease(config, "mac");
  var releases = realUrl(config.releasesUrl);
  var store = realUrl(config.chromeWebStoreUrl);

  // The Mac app.
  if (mac.ready) {
    each("[data-download-url]", function (link) {
      link.href = mac.downloadUrl;
      link.removeAttribute("aria-disabled");
      var label = link.querySelector("[data-label]");
      var ready = link.getAttribute("data-ready-label");
      if (label && ready) label.textContent = ready;
      noteOnClick(link);
    });

    var meta = mac.version ? words.version + mac.version : "";
    if (mac.fileSize) meta += meta ? " (" + mac.fileSize + ")" : mac.fileSize;
    meta += (meta ? " · " : "") + words.macos;
    each("[data-release-meta]", function (node) {
      node.textContent = meta;
      node.hidden = false;
    });
    each("[data-release-file]", function (node) {
      var file = fileLabel(mac);
      if (!file) return;
      node.textContent = ", " + file;
      node.hidden = false;
    });
    if (mac.sha256) {
      each("[data-release-sha-value]", function (node) { node.textContent = mac.sha256; });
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

  // Windows and Linux: the HTML already reads «Próximamente» and has no link; a real release turns the card on.
  ["windows", "linux"].forEach(function (id) {
    var release = platformRelease(config, id);
    if (!release.ready) return;
    each('[data-platform="' + id + '"]', function (card) {
      each("[data-platform-download]", function (link) {
        link.href = release.downloadUrl;
        link.hidden = false;
        noteOnClick(link);
      }, card);
      show("[data-platform-ready]", true, card);
      show("[data-platform-soon]", false, card);
      each("[data-platform-file]", function (node) {
        var file = fileLabel(release);
        if (!file) return;
        node.textContent = ", " + file;
        node.hidden = false;
      }, card);
      if (release.sha256) {
        each("[data-platform-sha-value]", function (node) { node.textContent = release.sha256; }, card);
        show("[data-platform-sha]", true, card);
      }
    });
  });

  // Each system's state in the switches.
  PLATFORMS.forEach(function (id) {
    var ready = platformRelease(config, id).ready;
    each('[data-os-status="' + id + '"]', function (node) {
      node.textContent = ready ? words.available : words.comingSoon;
    });
  });

  // The system switches: ARIA tabs (arrow keys, Home and End), every switch on the page showing the same system.
  var switches = document.querySelectorAll("[data-os-switch]");
  var visitor = detectPlatform(window.navigator);

  function select(id) {
    switches.forEach(function (tablist) {
      each('[role="tab"]', function (tab) {
        var on = tab.getAttribute("data-os") === id;
        tab.setAttribute("aria-selected", String(on));
        tab.tabIndex = on ? 0 : -1;
        var panel = document.getElementById(tab.getAttribute("aria-controls"));
        if (panel) panel.hidden = !on;
      }, tablist);
    });
  }

  switches.forEach(function (tablist) {
    tablist.hidden = false;
    tablist.addEventListener("click", function (event) {
      var tab = event.target.closest('[role="tab"]');
      if (tab && tablist.contains(tab)) select(tab.getAttribute("data-os"));
    });
    tablist.addEventListener("keydown", function (event) {
      var tabs = Array.prototype.slice.call(tablist.querySelectorAll('[role="tab"]'));
      var index = tabs.indexOf(document.activeElement);
      if (index < 0) return;
      var moves = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 };
      if (!(event.key in moves)) return;
      event.preventDefault();
      var next = tabs[(moves[event.key] + tabs.length) % tabs.length];
      select(next.getAttribute("data-os"));
      next.focus();
    });
  });

  if (switches.length) {
    document.documentElement.classList.add("os-tabs");
    if (visitor) show('[data-os-here="' + visitor + '"]', true);
    select(visitor || "mac");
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
