"""Screenshots of the live preview (preview/live.html): the real shell, real CSS, real webview JS."""
import pathlib
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
FILE = (ROOT / "preview" / "live.html").as_uri()

INIT = {
    "type": "init", "mode": "plan", "model": "META_ANON", "gatewayUrl": "http://localhost:4000",
    "hasWorkspace": True, "rootName": "deepseek_test",
    "permissions": {"autoReads": True, "autoEdits": True, "autoTerminal": True,
                    "confirmDestructive": True, "planFirst": False, "autoChecks": True, "autoReview": True},
    "textSizes": {"text": 100, "notes": 100}, "deepthink": False, "metaThink": False,
    "deepseekAccounts": [], "deepseekQueue": None,
}
CHATS = {
    "type": "chatList", "activeId": "c1",
    "chats": [
        {"id": "c1", "title": "Kairo UI refresh", "updatedAt": 0, "count": 12, "requests": 4, "files": 3, "live": "running"},
        {"id": "c2", "title": "DeepSeek session fix", "updatedAt": 0, "count": 8},
    ],
}
CHAT = {"type": "chatLoaded", "id": "c1", "entries": [], "turns": [], "busy": False}
OUT = pathlib.Path("/home/user")

with sync_playwright() as p:
    b = p.chromium.launch()
    pg = b.new_page(viewport={"width": 460, "height": 900}, device_scale_factor=2)
    pg.goto(FILE)
    pg.wait_for_timeout(300)
    pg.evaluate("(m) => window.__push(m)", INIT)
    pg.evaluate("(m) => window.__push(m)", CHAT)
    pg.wait_for_timeout(300)
    pg.screenshot(path=str(OUT / "live-chat.png"))
    # what is that empty strip above the composer?
    print(pg.evaluate("""() => {
      const c = document.querySelector('#composerWrap');
      return [...c.children].map(el => ({id: el.id, cls: el.className, hidden: el.hidden,
        h: Math.round(el.getBoundingClientRect().height), border: getComputedStyle(el).borderTopWidth}));
    }"""))

    pg.evaluate("(m) => window.__push(m)", CHATS)
    pg.click("#historyBtn")
    pg.wait_for_timeout(300)
    pg.screenshot(path=str(OUT / "live-history.png"))

    pg.click("#settingsBtn")
    pg.wait_for_timeout(300)
    pg.screenshot(path=str(OUT / "live-settings.png"))

    posted = pg.evaluate("() => window.__posted.map(m => m.type)")
    print("posted:", ", ".join(sorted(set(posted))))
    b.close()
