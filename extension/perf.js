(function () {
  "use strict";
  if (location.hostname !== "gemini.google.com") return;

  // Anti-1211: stay in isolated world and leave all page-world globals native.
  try {
    if (localStorage?.getItem("gl_raw_ui") === "1") {
      document?.documentElement?.classList?.add("gl-raw-ui");
    }
  } catch (_) {}
})();
