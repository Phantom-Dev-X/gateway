const {BaseChat} = require("./BaseChat");
const {CookieJar} = require("../auth/CookieJar");
const {buildBrowserHeaders} = require("../http/browser");
const {graphql, DOC_IDS} = require("../http/graphql");
const {openH2, h2Fetch} = require("../http/h2");

const HOME_URL = "https://www.meta.ai/";
// meta.ai's bot check. Datacenter and proxy IPs (never home ones, so far) get a
// 403 page whose only script POSTs to /__rd_verify_<token>?challenge=N and
// reloads; that POST sets an `rd_challenge` cookie (a day, Domain=meta.ai) the
// reload then carries. Measured 2026-10-17. GraphQL never serves the page.
// The cookie holds only for the IP that answered the POST (a host's rotating
// exit failed 648 of 650 loads, its sticky one never, 2026-10-28). Over
// HTTP/1.1 the check page says `Connection: close`, and undici's pool, cold,
// sends back-to-back requests over a second connection while the first is
// still connecting: three requests, three tunnels through a ProxyAgent, and a
// rotating exit gives each its own IP. Over HTTP/2 all three ride one
// connection (one tunnel, check passed; measured 2026-10-29). Through the
// host's own rotating proxy (a new IP per CONNECT): HTTP/1.1 passed 0 of 6,
// the verify POST answering 403 from its new IP; identityProxy 18 of 20 (one
// check refused, one dead exit), plus a picture whose socket, download and
// delete left from other IPs. One sticky IP that ran the check ~40 times in 15
// minutes got 429 on some verify POSTs.
const CHALLENGE = /\/__rd_verify_[^'"\s]*/;

// `err.code` of the errors _getIdentity throws (`err.status` is the page's).
const ERROR_CODES = {
  BOT_CHECK_REPEATED: "BOT_CHECK_REPEATED", // the check came back after one pass
  NOT_LOGGED_IN: "NOT_LOGGED_IN", // no check, and no token: the cookies
};

// Logged-in base. Cookies (`datr` + `ecto_1_sess`) authenticate the HTML and
// GraphQL endpoints directly; the DGW socket instead wants an `ecto1:` access
// token, which the server renders into the home page's RSC payload next to the
// viewer id:  …{"viewerId":"<fbid>","accessToken":"ecto1:…"}…
// So identity = one GET of https://www.meta.ai/ with the cookies (three when
// the bot check answers first). Cached per instance and re-fetched when a turn
// fails to open.
//
// `onIdentity` (optional) hears every load: {status, challenge, answered,
// token, closed}: the final page's status; whether the check came, its POST
// answered 2xx, a token came back, and the first page closed its connection
// (HTTP/1.1, so the check spanned connections). Never a body, never a cookie
// value.
//
// `identityProxy` (optional, "http://user:pass@host:port") carries the identity
// load, check and all, over one HTTP/2 connection through that proxy
// (src/http/h2.js); everything else still rides `dispatcher`. For a proxy that
// picks a new exit IP per CONNECT.
class AuthBase extends BaseChat {
  constructor({cookies, cookiesPath, mode, dispatcher, identityProxy, onIdentity} = {}) {
    super({mode, dispatcher});
    if (new.target === AuthBase) {
      throw new Error("AuthBase is abstract — instantiate AuthChat or AuthImageGen");
    }
    this._cookies = CookieJar.resolve({cookies, cookiesPath});
    if (!this._cookies.has("ecto_1_sess")) {
      throw new Error(
        "cookies have no `ecto_1_sess` — export them from a browser tab where meta.ai is logged in"
      );
    }
    this._identity = null;
    this._identityProxy = identityProxy;
    this._onIdentity = onIdentity;
  }

  get cookies() {
    return this._cookies;
  }

  async _getIdentity({refresh = false} = {}) {
    if (this._identity && !refresh) return this._identity;
    const headers = {
      ...buildBrowserHeaders({accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"}),
      "sec-fetch-dest": "document",
      "sec-fetch-mode": "navigate",
      "sec-fetch-site": "none",
      "upgrade-insecure-requests": "1",
    };
    const session = this._identityProxy ? await openH2(this._identityProxy, HOME_URL) : null;
    const load = async (url, method = "GET") => {
      const init = {method, headers: {...headers, cookie: this._cookies.toHeader()}};
      const response = session
        ? await h2Fetch(session, url, init)
        : await fetch(url, {...init, dispatcher: this._dispatcher});
      this._cookies.absorb(response.headers.getSetCookie());
      return [response, await response.text()];
    };
    // Sequential, each body read to the end, so HTTP/2 (identityProxy, or a
    // dispatcher that speaks it to www.meta.ai) keeps the whole check on one
    // connection (see above).
    let response, html, challenge, closed, verify; // verify: the POST's Response
    try {
      [response, html] = await load(HOME_URL);
      // The bot check: do what its script does, once — POST, keep the cookie,
      // load the page again.
      challenge = response.status === 403 && html.match(CHALLENGE);
      closed = response.headers.get("connection") === "close";
      if (challenge) {
        [verify] = await load(new URL(challenge[0], HOME_URL), "POST");
        [response, html] = await load(HOME_URL);
      }
    } finally {
      if (session) session.close();
    }
    // Quotes are backslash-escaped inside the RSC string; match both forms.
    const token = html.match(/\\?"accessToken\\?":\\?"(ecto1:[^"\\]+)/);
    const viewer = html.match(/\\?"viewerId\\?":\\?"(\d+)/);
    if (this._onIdentity) {
      const answered = Boolean(verify && verify.ok);
      this._onIdentity({status: response.status, challenge: Boolean(challenge), answered, token: Boolean(token), closed});
    }
    if (!response.ok || !token || !viewer) {
      const repeated = Boolean(challenge) && CHALLENGE.test(html);
      // `closed`: the check spanned connections, so a rotating exit moved the
      // IP under it (its verify POST answers 403). Otherwise it held one
      // connection, one IP, and failed anyway (429: rate-limited).
      const why = !repeated
        ? "cookies may be expired or not logged in. Re-export cookies.json from a logged-in meta.ai tab."
        : closed
          ? `its bot check (/__rd_verify_) answered again after one pass (verify POST: HTTP ${verify.status}): the ` +
            "exit IP most likely changed during the check (meta.ai closes HTTP/1.1 connections after its page, and " +
            "the pass holds only for the IP that earned it). Rotate the exit to a sticky-session one; a rotating " +
            "proxy cannot pass this over HTTP/1.1 (identityProxy runs it over one HTTP/2 connection; README: " +
            "Through a proxy)."
          : `its bot check (/__rd_verify_) answered again after one pass on one connection (verify POST: HTTP ` +
            `${verify.status}): this exit's IP was not let through` +
            `${verify.status === 429 ? " (meta.ai rate-limits the check per IP)" : ""}. Rotate the exit.`;
      throw Object.assign(new Error(`meta.ai served no access token (HTTP ${response.status}) — ${why}`), {
        code: repeated ? ERROR_CODES.BOT_CHECK_REPEATED : ERROR_CODES.NOT_LOGGED_IN,
        status: response.status,
      });
    }
    this._identity = {userId: viewer[1], accessToken: token[1], loggedOut: false};
    return this._identity;
  }

  // The account's history sidebar: [{id, title, updatedAt, pinned}].
  // ponytail: first page only (what the sidebar loads); add cursor paging when
  // someone needs more than that.
  async listConversations() {
    const data = await graphql(
      DOC_IDS.listConversations,
      {},
      {cookie: this._cookies.toHeader(), dispatcher: this._dispatcher}
    );
    const edges = [
      ...((data.pinnedConversations && data.pinnedConversations.edges) || []),
      ...((data.unpinnedConversations && data.unpinnedConversations.edges) || []),
    ];
    return edges.map(({node}) => ({
      id: node.conversationId || node.id,
      title: node.displayTitle || node.title || null,
      updatedAt: node.updatedAt || null,
      pinned: Boolean(node.pinned),
    }));
  }

  async deleteConversation(conversationId) {
    if (!conversationId) throw new Error("deleteConversation requires a conversationId");
    const data = await graphql(
      DOC_IDS.deleteConversation,
      {input: {id: conversationId}},
      {cookie: this._cookies.toHeader(), dispatcher: this._dispatcher}
    );
    const result = data && data.deleteConversation;
    if (!result || !result.success) {
      throw new Error(`deleteConversation failed: ${JSON.stringify(result)}`);
    }
    this._conversations.delete(conversationId);
    return true;
  }
}

module.exports = {AuthBase, ERROR_CODES};
