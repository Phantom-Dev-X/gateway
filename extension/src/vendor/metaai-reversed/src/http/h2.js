const http = require("http");
const http2 = require("http2");
const tls = require("tls");

// The identity page over HTTP/2 through an HTTP proxy, on ONE connection.
// meta.ai's bot check holds only for the IP that answered it, and over
// HTTP/1.1 its page closes the connection, so the verify POST and the reload
// leave on new ones: through a proxy that picks the exit IP per CONNECT, a new
// IP each (see AuthBase). One CONNECT tunnel carrying one h2 session keeps
// page, POST and reload on one IP. Node builtins only.
// ponytail: http:// proxies (CONNECT + Basic auth) only; add https:// or socks
// when a caller has one.
const TIMEOUT_MS = 30_000; // a good load took 12 s at most; dead rotating exits hang

// → an http2 session to `origin` through `proxyUrl`'s CONNECT tunnel.
function openH2(proxyUrl, origin) {
  const proxy = new URL(proxyUrl);
  if (proxy.protocol !== "http:") throw new Error(`identityProxy must be an http:// proxy URL, got ${proxy.protocol}`);
  const {hostname, port} = new URL(origin);
  const target = `${hostname}:${port || 443}`;
  const auth = proxy.username
    ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}`
    : null;
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: proxy.hostname,
      port: proxy.port || 80,
      method: "CONNECT",
      path: target,
      headers: {host: target, ...(auth ? {"proxy-authorization": auth} : {})},
      timeout: TIMEOUT_MS,
    });
    req.once("timeout", () => req.destroy(new Error(`identityProxy: no answer to CONNECT in ${TIMEOUT_MS / 1000}s`)));
    req.once("error", reject);
    req.once("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`identityProxy answered ${res.statusCode} to CONNECT ${target}`));
        return;
      }
      socket.setTimeout(0); // the session keeps its own
      const session = http2.connect(origin, {
        createConnection: () => tls.connect({socket, servername: hostname, ALPNProtocols: ["h2"]}),
      });
      session.setTimeout(TIMEOUT_MS, () => session.destroy(new Error(`identityProxy: ${hostname} went quiet for ${TIMEOUT_MS / 1000}s`)));
      session.on("error", reject); // a no-op once connected; streams carry later errors
      session.once("connect", () => resolve(session));
    });
    req.end();
  });
}

// fetch()'s shape on an h2 session: a Response (status, headers with
// getSetCookie()) whose body has already arrived in full.
function h2Fetch(session, url, {method = "GET", headers = {}} = {}) {
  const {pathname, search} = new URL(url);
  return new Promise((resolve, reject) => {
    const stream = session.request({...headers, ":method": method, ":path": pathname + search});
    stream.on("error", reject);
    stream.once("response", (head) => {
      const chunks = [];
      stream.on("data", (chunk) => chunks.push(chunk));
      stream.once("end", () => {
        const out = new Headers();
        for (const [name, value] of Object.entries(head)) {
          if (!name.startsWith(":")) for (const v of [].concat(value)) out.append(name, String(v));
        }
        resolve(new Response(Buffer.concat(chunks), {status: head[":status"], headers: out}));
      });
    });
    stream.end();
  });
}

module.exports = {openH2, h2Fetch};
