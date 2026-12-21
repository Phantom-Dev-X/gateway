// Runs on meta.ai. Its only job is to ask the background worker whether it should hand the login
// over — it never reads the page, never touches the DOM, and never sees a cookie itself.
//
// It only offers the login when Kairo opened THIS tab (it adds ?kairo_connect=1 to the address).
// That way, if several Chrome windows are open on meta.ai, only the profile Kairo asked for
// answers — otherwise whichever window loaded first could hand over the wrong account.
const marked = location.search.includes("kairo_connect") || location.hash.includes("kairo_connect");
if (marked) {
  chrome.runtime.sendMessage({ type: "meta-auto" }).catch(() => { /* Kairo not running: nothing to do */ });
}
