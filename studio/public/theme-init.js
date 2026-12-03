(function () {
  try {
    var stored = localStorage.getItem("studio-color-scheme");
    if (stored === "light" || stored === "dark") {
      var meta = document.querySelector('meta[name="color-scheme"]');
      if (meta) meta.setAttribute("content", stored);
    }
  } catch (_e) {
    // Ignore storage access failures in restricted browser profiles.
  }
})();
