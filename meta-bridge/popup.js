const statusEl = document.getElementById("status");
const goBtn = document.getElementById("go");

function show(text, kind) {
  statusEl.textContent = text;
  statusEl.className = kind === "ok" ? "ok" : kind === "bad" ? "bad" : "";
}

async function send() {
  goBtn.disabled = true;
  show("Sending this profile's meta.ai login to Kairo…");
  let r;
  try {
    r = await chrome.runtime.sendMessage({ type: "meta-connect" });
  } catch (e) {
    r = { ok: false, error: String((e && e.message) || e) };
  }
  goBtn.disabled = false;
  if (r && r.ok) {
    show(`Sent ✓ — Kairo is checking it with meta.ai now.\nPort ${r.port}. You can close this and see the result in Kairo.`, "ok");
  } else {
    show((r && r.error) || "Could not send the login.", "bad");
  }
}

goBtn.addEventListener("click", send);

// A paired profile does not need a tap: opening the popup tries once on its own.
chrome.runtime.sendMessage({ type: "meta-status" }).then((r) => {
  const pairedAt = r && r.state && r.state.kairoMetaPairedAt;
  if (pairedAt && Date.now() - pairedAt < 24 * 3600e3) {
    show("Paired with Kairo ✓ (login already sent). Press the button if you signed in again since.", "ok");
  } else {
    show("Press the button — Kairo must be waiting (Open Chrome & connect Meta AI in Kairo).");
  }
}).catch(() => show("Press the button to send this profile's meta.ai login."));

// When Kairo opens this profile at meta.ai, the popup is often opened straight after login.
// Nothing auto-posts: cookies are credentials, so a human presses the button.
