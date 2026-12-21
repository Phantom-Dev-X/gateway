# Vendored: metaai-reversed 0.3.0

Source: https://github.com/myounis1996/metaai-reversed (MIT — see `LICENSE`).
Copied unmodified. It talks to meta.ai's private DGW WebSocket + protobuf protocol.

Why vendored rather than a dependency: the package is published only as a git URL, so an
`npm install` would need network access to GitHub, and the upstream repo could disappear
underneath a build. It has no dependencies of its own and is 120 KB, so it is copied in and
bundled by esbuild like any other source file.

Upstream can change the protocol at any time. If Meta ships a breaking change, re-vendor from
a newer tag rather than patching here.
