// Runs on meta.ai. Its only job is to ask the background worker whether it should hand the login
// over — it never reads the page, never touches the DOM, and never sees a cookie itself.
//
// The background worker only sends anything when Kairo is actually waiting on its port, so a
// normal visit to meta.ai (with Kairo closed, or not connecting) sends nothing anywhere.
chrome.runtime.sendMessage({ type: "meta-auto" }).catch(() => { /* Kairo not running: nothing to do */ });
