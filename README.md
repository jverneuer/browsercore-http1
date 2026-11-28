# @browsercore/http1

[![npm version](https://img.shields.io/npm/v/@browsercore/http1)](https://www.npmjs.com/package/@browsercore/http1)
[![CI](https://img.shields.io/github/actions/workflow/status/jverneuer/browsercore-http1/ci.yml?label=ci)](https://github.com/jverneuer/browsercore-http1/actions/workflows/ci.yml)

An HTTP/1.1 client over any duplex byte stream. Serializes requests, parses
responses, and manages the HTTP/1.1 protocol state machine: keep-alive, chunked
transfer-encoding, content-encoding decompression, redirect following, and a
cookie-header integration seam. Knows nothing about the underlying transport;
higher layers (`@browsercore/fetch`, `@browsercore/cookies`) compose
exclusively through its exports.

## Install

```sh
npm install @browsercore/http1
```

## Quick usage

```ts
import { connectHttp1, RedirectLimitError } from "@browsercore/http1";

const conn = await connectHttp1({ transport });
try {
    const res = await conn.request({
        method: "GET",
        url: "/index.html",
        headers: new Map([["host", "example.com"]]),
        body: { kind: "empty" },
    });
    console.log(res.statusCode, res.body);
} finally {
    await conn.close();
}
```

## Public API

| Export | Kind | Purpose |
| --- | --- | --- |
| `connectHttp1()` | function | Wrap a transport with the HTTP/1.1 protocol |
| `Http1Connection` | interface | Public contract higher layers depend on |
| `Http1ConnectionImpl` | class | Concrete connection (serial request/response) |
| `HttpRequest` | interface | Serializable request |
| `HttpResponse` | interface | Parsed response |
| `ParsedHeaders` | interface | Parsed header container, a flat last-wins `ReadonlyMap` view plus `getHeaderValues(name)` (every value in wire order) |
| `ParsedHeadersImpl` | class | Immutable `ParsedHeaders` implementation built by `parseResponse` |
| `ParsedHeaderPair` | interface | One ordered `[name, value]` wire pair |
| `InformationalResponseHook` | type | `(statusCode, headers)` callback shape for `HttpRequest.onInformationalResponse` |
| `HttpBodyKind` | discriminated union | `empty` / `bytes` body |
| `HttpMethod` | literal union | Supported HTTP methods |
| `Http1ConnectionState` | discriminated union | `idle \| in_flight \| closing \| closed` |
| `Http1CloseReason` | discriminated union | Why a connection closed |
| `Http1Options` | interface | Options for `connectHttp1()` |
| `CookieInterceptor` | interface | Cookie-jar integration seam |
| `serializeRequest()` | function | Request → wire bytes |
| `parseResponse()` | function | Wire bytes → response + bytes consumed |
| `classifyTransferEncoding()` | function | The one transfer-encoding framing decision shared by the framing classifier and `parseResponse` |
| `TransferEncodingFraming` | type | Discriminated result of `classifyTransferEncoding()` (`absent` / `chunked` / `unsupported` with the offending coding) |
| `classifyContentLength()` | function | The one content-length framing decision (RFC 9112 §6.3 rule 4) shared by both framing stages |
| `ContentLengthFraming` | type | Discriminated result of `classifyContentLength()` (`absent` / `length` / `conflicting` with the offending values) |
| `parseChunkedEncoding()` | function | Decode a chunked body stream |
| `decompressBody()` | function | Decode a `content-encoding` body |
| `followRedirects()` | function | Standalone redirect-following helper (`303` → GET with the body stripped; `301`/`302`/`307`/`308` preserve method and body; stops at a missing `Location`, the redirect limit, or a repeated URL) |
| `Http1Error` | class | Base typed error |
| `RedirectLimitError` | class | Redirect chain exceeded (limit or a repeated URL — the visited trail is carried) |
| `InvalidResponseError` | class | Unparseable response bytes |
| `ContentEncodingError` | class | Unsupported/corrupt content-encoding |
| `ChunkEncodingError` | class | Malformed chunked encoding |
| `UnsupportedTransferEncodingError` | class | `transfer-encoding` whose final coding is not `chunked` — the body cannot be delimited safely |
| `ConnectionClosedError` | class | Transport died before a complete response, or a request was issued on an already-closed connection (`bytesReceived` = 0 or the partial prefix) |
| `ConnectionClosingError` | class | A request was issued while the connection is draining (`closing`) — no new requests allowed |
| `ResponseTruncatedError` | class | Transport died mid-body — the response had started, the framed body came up short |
| `ResponseTruncation` | type | Discriminated union carried by `ResponseTruncatedError.truncation` (`content-length` with `expected`/`received`, or `chunked`) |
| `SwitchingProtocolsError` | class | `101 Switching Protocols` received — an upgraded protocol would own the connection |
| `TooManyInformationalResponsesError` | class | More than 10 interim (1xx) responses in a row before the final response |
| `InformationalResponseHookError` | class | The request's `onInformationalResponse` hook threw (hook's error preserved as `cause`) |
| `ConflictingContentLengthError` | class | `content-length` lines disagreeing on the byte count, or an off-grammar value (RFC 9112 §6.3 rule 4) |
| `DecodeError` | class | ASCII decode out-of-bounds guard (carries the `index`) |
| `formatHeaderName()` | function | Case a header field name per `HeaderCasing` |
| `HeaderCasing` | literal union | Wire casing of request header names: `lowercase` (default) / `title` / `original` |
| `Headers` | type alias | Alias of `ParsedHeaders` |
| `StartLine` | discriminated union | Parsed request or status start-line |
| `ParseResponseOptions` | interface | Options for `parseResponse()` (`headerTerminated` skips body framing for HEAD/1xx/204/304 messages) |
| `ParseResponseResult` | interface | `parseResponse()` result: `response` plus `bytesConsumed` for keep-alive draining |
| `ContentEncoding` | literal union | `gzip` / `deflate` / `br` — the decodable `content-encoding` values |
| `isSupportedContentEncoding()` | function | Whether a `content-encoding` value is decodable here |
| `DecompressionProvider` | interface | The injected decompression seam: `decompress(data, encoding): Uint8Array` |
| `isRedirectStatus()` | function | Whether a status triggers redirect handling |
| `RedirectStatusCode` | literal union | `301` / `302` / `303` / `307` / `308` |
| `resolveRedirectUrl()` | function | Resolve a `Location` value against the current absolute URL |
| `FollowRedirectsOptions` | interface | Options for `followRedirects()` (`maxRedirects`, default 20) |
| `Http1ConnectionId` | branded type | Opaque connection identifier |
| `CookieUrl` | interface | The URL subset (host/path/protocol) a `CookieInterceptor` matches and stores against |
| `assertNever()` | function | Exhaustiveness check for discriminated-union switches |
| `nodeRandomSource` | constant | Default `RandomSource` (backed by `node:crypto.randomBytes`) |

## Connection death: typed errors, never a truncated body

When the transport dies mid-exchange, `request()` classifies the death against
the response's framing decision (RFC 9112 §6.3) and rejects — it never resolves
a partially-received body:

- **Nothing received, or the header block is incomplete** →
  `ConnectionClosedError` carrying `bytesReceived` (0, or the size of the
  partial prefix). This is the signal a caller keys a transparent retry of a
  REUSED keep-alive connection on (Chromium
  `HttpNetworkTransaction::ShouldResendRequest`: resend only when no response
  had started). A rejecting `transport.write()` surfaces the same way, with the
  transport's error preserved as `cause`.
- **Headers complete, framed body short** — fewer body bytes than
  `content-length` promised, or a chunked body without its terminating
  zero-size chunk — → `ResponseTruncatedError`: `statusCode` plus
  `truncation`, either
  `{ framing: "content-length", expected, received }` or
  `{ framing: "chunked" }`. The response had already started, so it must
  surface as an error: a silently short body is corruption the caller cannot
  detect. Both errors match by `instanceof` and by their `kind` on
  `Http1Error.kind` (`"ConnectionClosedError"` /
  `"ResponseTruncatedError"`).
- **Close-delimited** (no `content-length`, not chunked, and not a
  HEAD/1xx/204/304 response): the close IS the body's end delimiter
  (RFC 9112 §6.3 item 3), so the response resolves with the buffered bytes —
  unchanged behaviour, not an error.
- HEAD, 1xx, 204 and 304 responses still resolve at the header terminator
  alone, regardless of the framing headers they carry (RFC 9110 §9.3.3).
- After any of these failures the connection instance fails further `request()`
  calls fast with the same closed errors — it never hangs on a dead transport.

### Interim (1xx) responses and Transfer-Encoding precedence (0.2.8)

- **Interim responses are consumed and skipped** (RFC 9110 §15.3): `100
  Continue`, `103 Early Hints` and every other 1xx except `101` are drained
  exactly (a 1xx is terminated by its header block, RFC 9112 §6.3 item 1) and
  `request()` resolves with the FINAL response only. Resolving with the
  interim — the previous behaviour — left the real response buffered for the
  NEXT request on the keep-alive connection: a response mix-up. More than 10
  interim responses in a row reject with `TooManyInformationalResponsesError`.
  `101 Switching Protocols` is a FINAL response that hands the byte stream to
  an upgraded protocol this client cannot honor, so it rejects with
  `SwitchingProtocolsError` instead of being skipped.
- **`onInformationalResponse` hook**: requests may carry
  `onInformationalResponse?: (statusCode, headers) => void`. It is invoked
  synchronously, once per interim response and before reading continues, with
  the interim status and its parsed headers (e.g. Early Hints `Link` headers
  while the real response is still in flight). When absent, behaviour is
  identical. A throwing hook rejects the request with
  `InformationalResponseHookError`, the hook's error preserved as `cause`
  (the same wrapper pattern as a failed `transport.write()`).
- **Desynchronising outcomes close the connection**: `SwitchingProtocolsError`,
  `TooManyInformationalResponsesError`, `InformationalResponseHookError`,
  `UnsupportedTransferEncodingError` and `ConflictingContentLengthError` all
  leave the byte stream at an unknown message boundary — the poisoned
  exchange's remaining bytes would otherwise be handed to whichever request
  reads next (the next request used to RESOLVE with the previous exchange's
  final response). The connection therefore abandons itself: it goes terminal,
  `closed` with a `desynchronised` close reason carrying the triggering error,
  the transport is closed underneath, and every later `request()` rejects with
  the typed `ConnectionClosedError` (`bytesReceived: 0`, message naming the
  `desynchronised` reason) without anything being written.
- **Transfer-Encoding overrides Content-Length** (RFC 9112 §6.3 rule 3): the
  framing classifier and `parseResponse` share ONE decision
  (`classifyTransferEncoding()`) over ONE joined multi-value extraction —
  every `transfer-encoding` header line, comma-joined (RFC 9112 §5.3), so a
  value split or duplicated across lines cannot read differently at each
  stage. A response carrying both headers is framed chunked AND decoded
  chunked — previously the classifier cut the body at `content-length` while
  the parser decoded chunked, corrupting keep-alive framing in both
  directions. A `transfer-encoding` whose final coding is not `chunked`
  (e.g. `gzip`, or `chunked` applied more than once) rejects with
  `UnsupportedTransferEncodingError` before any body byte is consumed — never
  silently re-framed as content-length or close-delimited. HEAD/1xx/204/304
  responses are header-terminated, so lying framing headers there (including a
  hostile `transfer-encoding: gzip`) never trigger the rejection.
- **Conflicting or off-grammar Content-Length is rejected** (RFC 9112 §6.3
  rule 4): both stages run `classifyContentLength()` over every
  `content-length` line. The value must be `1*DIGIT` — `Number()`-style
  leniency (`0x10` → 16, `+5` → 5, `5e0` → 5) is gone — and lines whose
  values disagree on one decimal byte count reject with
  `ConflictingContentLengthError`. Previously the classifier took the first
  value while the parser took the last: the body was sliced with one number
  and the remainder stayed in the keep-alive buffer. Duplicates agreeing on
  the same decimal value (`5` and `05`) remain legal, and a value-less
  `content-length:` line carries no length claim (treated as absent: a lone
  empty line close-delimits the message; beside a `5` line it frames the body
  with `5`).
- **`ConnectionClosedError.bytesReceived` counts only bytes toward the FINAL
  response**: interim responses drained before it are excluded, so `0` still
  means "the final response never started" even when interim traffic had
  already flowed — the transparent-retry signal stays keyed to the final
  response's progress.

## Dependency graph

```
@browsercore/http1
  └─ @browsercore/compression
  └─ @browsercore/contracts
  └─ @browsercore/transport
        └─ node:net / node:dns / node:crypto
```

`@browsercore/compression` wraps `node:zlib`, and http1 calls it rather than
opening `node:zlib` itself. http1 also does NOT import `node:events`: event
emission is composed exclusively through the injected `EventProvider` on the
`Transport` it consumes (browsersmith, the composition root, provides the
runtime backend). `@browsercore/contracts` supplies the canonical
`Clock` injected via `Http1Options.clock` (see below).

## Canonical Clock (0.2.6)

Since 0.2.6 the `clock` option is typed as the canonical `Clock` from
`@browsercore/contracts`, the single time interface every protocol package
injects (the replaceability audit's five package-local Clock shapes are being
collapsed onto it). The local `{ now(): number }` subset http1 used to declare
is gone; the full canonical surface is:

- `now()`, wall-clock epoch ms (timestamps, ids)
- `monotonic()`, monotonic ms (elapsed/deadline math; never compare against `now()`)
- `sleep(ms)`, promise-based delay
- `setTimeout(ms, fn)` / `clearTimeout(handle)`, ms-first one-shot timers with
  an opaque `TimerHandle`

http1 itself only reads `now()` (connection ids); timers and monotonic time
are available from the same seam for future deadline logic. The default
`systemClock` delegates to the platform globals (`Date.now()`,
`performance.now()`, global timers) and implements the full shape, so callers
that previously passed a bare `{ now(): number }` object must widen it (import
`Clock` from `@browsercore/contracts`).

## Platform threading

`Http1Options` accepts an optional `platform?: Platform` field. When supplied,
any service not passed as an individual field is resolved from the Platform
composition root:

| Option field | Resolved from |
| --- | --- |
| `decompressionProvider` | `platform.compression` |
| `clock` | `platform.time` (the `Time` alias of the canonical `Clock`) |

Individual fields always take precedence, so existing callers that pass
`decompressionProvider`/`clock` directly keep working unchanged. This is the
migration path toward DI through Platform: callers move from passing individual
service fields to threading a single Platform (assembled by `browsersmith`) through
every protocol package. See `@browsercore/contracts` for the `Platform` interface.

## Position in BrowserCore

```
Application
      │
   @browsercore/http1
      │
   @browsercore/tls
      │
@browsercore/transport
      │
     TCP
```

Every higher networking layer communicates with the network exclusively through the layers below it.


## Contributing

Contributions are welcome: bug reports, reproductions, docs and code alike. Start with [CONTRIBUTING.md](CONTRIBUTING.md); the full guide lives in the [browsersmith repo](https://github.com/jverneuer/browsersmith/blob/main/CONTRIBUTING.md). First timer? Check the [`good first issue`](https://github.com/jverneuer/browsercore-http1/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) label. Security issues: [SECURITY.md](SECURITY.md), never a public issue.

## License

MIT
