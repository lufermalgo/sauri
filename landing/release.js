// Fills the download blocks from the release config (#sauri-release) at the top of index.html.
// The HTML works on its own, in its published state: every download links to the latest release on GitHub and the
// extension to the Chrome Web Store. Each system's entry ("mac" keeps the top-level keys, then "windows" and "linux")
// turns its downloads on only with a real https downloadUrl; without one that system reads «Próximamente», with no
// link. The split buttons (hero and closing) download the visitor's system and list every system in a menu; the
// download cards stay alike; the first-use guide switch starts on the visitor's system. The checksum, version and
// file size are shown only when set and well formed. Inside the Linux card, the AppImage ("linux.appImage") appears
// as a second option under the .deb only when both have a real downloadUrl. The extension becomes «Agregar a Chrome»
// only with a real store URL.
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

  // The Linux AppImage, the second option of the Linux card: "appImage" inside the "linux" entry.
  function linuxAppImage(config) {
    var linux = config && config.linux;
    return platformRelease({ appImage: linux && typeof linux === "object" ? linux.appImage : null }, "appImage");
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

  var api = {
    PLATFORMS: PLATFORMS, realUrl: realUrl, platformRelease: platformRelease, linuxAppImage: linuxAppImage,
    detectPlatform: detectPlatform
  };
  if (typeof module === "object" && module.exports) module.exports = api;
  if (typeof document === "undefined") return;

  // The page's language (<html lang>) picks the words this script writes: index.html is Spanish, en/index.html English.
  var en = document.documentElement.lang === "en";
  var words = en
    ? { started: "Your download has started. When it finishes, follow the ", guide: "steps to open it the first time",
        installHref: "#install", version: "Version ", versionLower: "version ", download: "Download for ",
        soon: "Coming soon", available: "Available", comingSoon: "Coming soon",
        names: { mac: "Mac", windows: "Windows", linux: "Linux" },
        needs: { mac: "macOS 14 or later", windows: "Windows 10 or 11", linux: "Ubuntu 22.04 or 24.04" },
        visitorSoon: function (name) { return "The " + name + " version is coming soon. In the meantime, you can download Sauri for another system."; } }
    : { started: "Tu descarga empezó. Cuando termine, sigue los ", guide: "pasos para abrirla la primera vez",
        installHref: "#instalar", version: "Versión ", versionLower: "versión ", download: "Descargar para ",
        soon: "Disponible pronto", available: "Disponible", comingSoon: "Próximamente",
        names: { mac: "Mac", windows: "Windows", linux: "Linux" },
        needs: { mac: "macOS 14 o posterior", windows: "Windows 10 u 11", linux: "Ubuntu 22.04 o 24.04" },
        visitorSoon: function (name) { return "La versión para " + name + " llega pronto. Mientras tanto, puedes descargar Sauri para otro sistema."; } };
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
      if (link.getAttribute("aria-disabled") === "true") return;
      var group = link.closest("[data-download-group]");
      var note = group && group.querySelector("[data-download-note]");
      if (!note) return;
      note.hidden = false;
      note.innerHTML = "";
      note.append(words.started);
      var guide = document.createElement("a");
      guide.href = words.installHref;
      guide.textContent = words.guide;
      note.append(guide, ".");
    });
  }

  function enable(link, url) {
    link.href = url;
    link.removeAttribute("aria-disabled");
  }

  function disable(link) {
    link.removeAttribute("href");
    link.setAttribute("aria-disabled", "true");
  }

  var releasesById = {};
  PLATFORMS.forEach(function (id) { releasesById[id] = platformRelease(config, id); });
  var releases = realUrl(config.releasesUrl);
  var store = realUrl(config.chromeWebStoreUrl);
  var visitor = detectPlatform(window.navigator);

  if (releases) {
    each("[data-releases-url]", function (link) {
      link.href = releases;
    });
  }

  // Which systems are out: the «pronto» marks in the hero, the card badges and the guide switch.
  PLATFORMS.forEach(function (id) {
    var release = releasesById[id];
    show('[data-os-soon="' + id + '"]', !release.ready);
    each('[data-os-status="' + id + '"]', function (node) {
      node.textContent = release.ready ? words.available : words.comingSoon;
    });
  });

  // The download cards, one per system, all visible.
  each("[data-platform]", function (card) {
    var id = card.getAttribute("data-platform");
    var release = releasesById[id];
    if (!release) return;
    show("[data-platform-ready]", release.ready, card);
    show("[data-platform-soon]", !release.ready, card);
    each("[data-platform-download]", function (link) {
      if (release.ready) enable(link, release.downloadUrl);
      else disable(link);
      noteOnClick(link);
    }, card);
    each("[data-platform-file]", function (node) {
      var file = release.ready ? fileLabel(release) : "";
      node.textContent = file ? ", " + file : "";
      node.hidden = !file;
    }, card);
    each("[data-platform-sha-value]", function (node) { node.textContent = release.sha256; }, card);
    show("[data-platform-sha]", release.ready && Boolean(release.sha256), card);
  });

  // The AppImage under the .deb in the Linux card; once it is there, the .deb's texts name the .deb.
  var appImage = linuxAppImage(config);
  var appImageShown = releasesById.linux.ready && appImage.ready;
  show("[data-appimage-ready]", appImageShown);
  each("[data-appimage-download]", function (link) {
    if (appImageShown) enable(link, appImage.downloadUrl);
    else disable(link);
    noteOnClick(link);
  });
  each("[data-appimage-file]", function (node) {
    var file = appImageShown ? fileLabel(appImage) : "";
    node.textContent = file ? ", " + file : "";
    node.hidden = !file;
  });
  each("[data-appimage-sha-value]", function (node) { node.textContent = appImage.sha256; });
  show("[data-appimage-sha]", appImageShown && Boolean(appImage.sha256));
  if (appImageShown) {
    each("[data-appimage-swap]", function (node) { node.textContent = node.getAttribute("data-appimage-swap"); });
  }

  // The split buttons: the main part downloads the visitor's system (the Mac when the visitor's system is not out
  // yet, or is unknown); the chevron opens a menu with every system.
  var primaryId = visitor && releasesById[visitor].ready ? visitor
    : PLATFORMS.filter(function (id) { return releasesById[id].ready; })[0] || null;
  var primary = primaryId ? releasesById[primaryId] : null;

  each("[data-release-meta]", function (node) {
    if (!primary) return;
    var meta = primary.version ? words.version + primary.version : "";
    if (primary.fileSize) meta += meta ? " (" + primary.fileSize + ")" : primary.fileSize;
    node.textContent = meta + (meta ? " · " : "") + words.needs[primaryId];
    node.hidden = false;
  });
  each("[data-visitor-soon]", function (node) {
    var waiting = visitor && !releasesById[visitor].ready;
    node.textContent = waiting ? words.visitorSoon(words.names[visitor]) : "";
    node.hidden = !waiting;
  });

  each("[data-split]", function (split) {
    var main = split.querySelector("[data-split-main]");
    var toggle = split.querySelector("[data-split-toggle]");
    var menu = split.querySelector("[data-split-menu]");
    var label = main && main.querySelector("[data-split-label]");
    if (main) {
      if (primary) {
        enable(main, primary.downloadUrl);
        if (label) label.textContent = words.download + words.names[primaryId];
      } else {
        disable(main);
        if (label) label.textContent = words.soon;
      }
      noteOnClick(main);
    }
    each("[data-split-item]", function (item) {
      var release = releasesById[item.getAttribute("data-split-item")];
      if (!release) return;
      if (release.ready) enable(item, release.downloadUrl);
      else disable(item);
      noteOnClick(item);
    }, split);
    if (!toggle || !menu) return;

    // An APG menu button: Enter, Space or the arrows open it and move focus into it; Esc and Tab close it.
    // Open and closed are a class, not `hidden`, so the CSS spring can reverse from wherever it is.
    var items = Array.prototype.slice.call(menu.querySelectorAll("a"));
    menu.setAttribute("role", "menu");
    items.forEach(function (item) {
      item.setAttribute("role", "menuitem");
      item.tabIndex = -1;
    });
    toggle.hidden = false;
    split.classList.add("split--menu");

    function isOpen() {
      return split.classList.contains("split--open");
    }
    function open(focusLast) {
      split.classList.add("split--open");
      toggle.setAttribute("aria-expanded", "true");
      items[focusLast ? items.length - 1 : 0].focus();
    }
    function close(refocus) {
      if (!isOpen()) return;
      split.classList.remove("split--open");
      toggle.setAttribute("aria-expanded", "false");
      if (refocus) toggle.focus();
    }
    toggle.addEventListener("click", function () {
      if (isOpen()) close(true);
      else open(false);
    });
    toggle.addEventListener("keydown", function (event) {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      open(event.key === "ArrowUp");
    });
    menu.addEventListener("keydown", function (event) {
      var index = items.indexOf(document.activeElement);
      var moves = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: items.length - 1 };
      if (event.key === "Escape") {
        event.preventDefault();
        close(true);
      } else if (event.key === "Tab") {
        close(false);
      } else if (event.key in moves) {
        event.preventDefault();
        items[(moves[event.key] + items.length) % items.length].focus();
      }
    });
    menu.addEventListener("click", function (event) {
      var item = event.target.closest("a");
      if (!item) return;
      if (item.getAttribute("aria-disabled") === "true") {
        event.preventDefault();
        return;
      }
      close(false);
    });
    document.addEventListener("click", function (event) {
      if (!split.contains(event.target)) close(false);
    });
  });

  // The first-use guide: ARIA tabs (arrow keys, Home and End) that start on the visitor's system.
  var switches = document.querySelectorAll("[data-os-switch]");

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
    select(visitor || "mac");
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
