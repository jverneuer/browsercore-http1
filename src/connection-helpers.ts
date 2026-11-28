/**
 * Byte-level helpers for {@link Http1ConnectionImpl}.
 *
 * Pure scanning/decoding functions over raw response bytes — factored out of
 * `connection.ts` so the connection class stays focused on lifecycle and
 * request/response orchestration. These are package-internal (not re-exported
 * from index.ts). Framing INTERPRETATION lives in message.ts
 * (`classifyTransferEncoding`) — the helpers here only extract the raw header
 * values so the one framing decision cannot be duplicated or drift.
 */

import type { Http1CloseReason, HttpMethod, ParsedHeaders } from "./types.js";
import { classifyTransferEncoding } from "./message.js";
import { assertNever, decodeAscii, consumeTrailers } from "./utils.js";

/** Find the offset of the `\r\n\r\n` header terminator, or -1 if not present. */
export function findHeaderEnd(buf: Uint8Array): number {
    for (let i = 0; i + 3 < buf.length; i++) {
        if (
            buf[i] === 0x0d &&
            buf[i + 1] === 0x0a &&
            buf[i + 2] === 0x0d &&
            buf[i + 3] === 0x0a
        ) {
            return i;
        }
    }
    return -1;
}

/**
 * Extract EVERY `content-length` header value from a header block, verbatim
 * (trimmed), in wire order — the raw strings the shared
 * `classifyContentLength` decision (message.ts) interprets.
 *
 * A global scan is required, not first-wins: RFC 9112 §6.3 rule 4 makes
 * duplicated `content-length` lines with differing values a MUST-reject, and
 * a first-line-only view would hide exactly the second line that conflicts.
 * The parser derives the same array from `getHeaderValues`, so both framing
 * stages decide on identical input.
 */
export function extractContentLengthValues(headerText: string): string[] {
    const values: string[] = [];
    const pattern = /(?:^|\n)content-length:[ \t]*([^\r\n]+)/giu;
    let match = pattern.exec(headerText);
    while (match !== null) {
        const value = match[1];
        if (value !== undefined) {
            const trimmed = value.trim();
            // A value-less `content-length:` line (empty after trimming) carries
            // no length claim and is dropped here — exactly like the parser's
            // joined view — so both stages treat it as ABSENT instead of
            // disagreeing (a lone empty line close-delimits; `Number("")` would
            // have framed it zero-length).
            if (trimmed !== "") {
                values.push(trimmed);
            }
        }
        match = pattern.exec(headerText);
    }
    return values;
}

/**
 * Extract the `content-length` framing length, or `undefined` if absent (or
 * not a valid non-negative decimal integer). A thin convenience over
 * {@link extractContentLengthValues} for callers that only want the number —
 * the framing decision itself lives in `classifyContentLength` (message.ts).
 */
export function extractContentLength(headerText: string): number | undefined {
    const values = extractContentLengthValues(headerText);
    const first = values[0];
    if (first === undefined) {
        return undefined;
    }
    const length = Number(first);
    return Number.isInteger(length) && length >= 0 ? length : undefined;
}

/**
 * Extract the `transfer-encoding` field as ONE joined value over EVERY
 * `transfer-encoding` line (RFC 9112 §5.3 — a field's values may arrive on
 * multiple lines), or `undefined` if the header is absent.
 *
 * The join mirrors what `parseResponse` derives from the parsed multi-value
 * view, so the classifier and the parser hand `classifyTransferEncoding` the
 * IDENTICAL string — a first-line-only view here would let
 * `transfer-encoding: chunked` followed by `transfer-encoding: gzip` decode
 * one layer of a two-layer framing. The value is not interpreted here; it is
 * handed to the single framing decision (message.ts).
 */
export function extractTransferEncoding(headerText: string): string | undefined {
    const values: string[] = [];
    const pattern = /(?:^|\n)transfer-encoding:[ \t]*([^\r\n]+)/giu;
    let match = pattern.exec(headerText);
    while (match !== null) {
        const value = match[1];
        if (value !== undefined) {
            const trimmed = value.trim();
            // Same value-less-line rule as extractContentLengthValues: an
            // empty `transfer-encoding:` line is dropped so the classifier and
            // the parser (which filters empties too) see identical input.
            if (trimmed !== "") {
                values.push(trimmed);
            }
        }
        match = pattern.exec(headerText);
    }
    return values.length === 0 ? undefined : values.join(", ");
}

/** Whether the response uses chunked transfer-encoding. */
export function isChunkedEncoding(headerText: string): boolean {
    // Delegates to the shared decision so this predicate cannot disagree with
    // parseResponse or the framing classifier. Note the semantics this pins:
    // only a FINAL chunked coding counts — `chunked, gzip` is unsupported
    // (the last coding is what delimits the body), not "contains chunked".
    return classifyTransferEncoding(extractTransferEncoding(headerText)).kind === "chunked";
}

/**
 * Extract the status code from the start of a response header block — the
 * status line is the first CRLF-terminated line. Returns `undefined` when the
 * bytes do not begin with a well-formed status line, so the caller falls back
 * to header-driven framing for such garbage.
 */
export function extractStatusCode(headerText: string): number | undefined {
    const firstLineEnd = headerText.indexOf("\r\n");
    const statusLine = firstLineEnd >= 0 ? headerText.slice(0, firstLineEnd) : headerText;
    const match = /^HTTP\/\d\.\d\s+(\d{3})/u.exec(statusLine);
    if (match === null) {
        return undefined;
    }
    const code = match[1];
    return code === undefined ? undefined : Number(code);
}

/**
 * Whether an HTTP/1.1 response is body-less by framing rules — RFC 9110 §9.3.3
 * / RFC 9112 §6.3: a response to a HEAD request, and any 1xx (Informational),
 * 204 (No Content) or 304 (Not Modified) response, is always terminated by the
 * first empty line after the header fields, REGARDLESS of the header fields
 * present. A `content-length` or `transfer-encoding` header in such a response
 * describes what an equivalent GET would carry — never this message — so
 * framing must never wait for body bytes on these responses.
 */
export function isBodylessResponse(method: HttpMethod, statusCode: number | undefined): boolean {
    if (method === "HEAD") {
        return true;
    }
    if (statusCode === undefined) {
        return false;
    }
    return (statusCode >= 100 && statusCode < 200) || statusCode === 204 || statusCode === 304;
}

/**
 * Whether a status is an interim (1xx) response the connection can consume
 * and skip: `request()` must resolve with the FINAL response only
 * (RFC 9110 §15.3), so 100/102/103/etc. are drained and read past.
 *
 * 101 is excluded on purpose: it is a FINAL response that hands the byte
 * stream to an upgraded protocol (RFC 9110 §15.3.2) — skipping it as interim
 * would hang the request waiting for a second final response this protocol
 * can never receive, so it rejects with `SwitchingProtocolsError` instead.
 * The status-based check is method-independent on purpose: a `103 Early
 * Hints` before a HEAD's final 200 is still interim (RFC 9110 §15.3 applies
 * to every request method).
 */
export function isInterimStatus(statusCode: number): boolean {
    return statusCode >= 100 && statusCode < 200 && statusCode !== 101;
}

/**
 * Find the offset just past the end of a chunked body in `buf`, starting the
 * scan at `bodyStart`. Returns -1 if the terminating chunk has not arrived.
 */
export function findChunkedBodyEnd(buf: Uint8Array, bodyStart: number): number {
    let offset = bodyStart;
    while (offset < buf.length) {
        // Find the end of the chunk-size line.
        let lineEnd = -1;
        for (let i = offset; i + 1 < buf.length; i++) {
            if (buf[i] === 0x0d && buf[i + 1] === 0x0a) {
                lineEnd = i;
                break;
            }
        }
        if (lineEnd === -1) {
            return -1;
        }

        const sizeLine = decodeAscii(buf, offset, lineEnd);
        // exec returns null (not undefined) when there is no match.
        if (!/^[0-9a-fA-F]+(?:;[^\r\n]*)?$/u.test(sizeLine)) {
            return -1;
        }

        const size = Number.parseInt(sizeLine, 16);
        const dataStart = lineEnd + 2;

        if (size === 0) {
            // last-chunk = "1*("0") [ chunk-ext ] CRLF" — no chunk-data, no
            // trailing data CRLF. dataStart points just past the "0\r\n".
            // trailer-part follows: zero or more header-field lines, then a
            // final blank line. consumeTrailers returns the offset just past
            // that final blank line, or -1 if the buffer doesn't hold it all.
            const trailerEnd = consumeTrailers(buf, dataStart);
            return trailerEnd === -1 ? -1 : trailerEnd;
        }

        const dataEnd = dataStart + size;
        const chunkEnd = dataEnd + 2; // trailing \r\n after chunk data

        if (chunkEnd > buf.length) {
            return -1;
        }
        if (buf[dataEnd] !== 0x0d || buf[dataEnd + 1] !== 0x0a) {
            return -1;
        }

        offset = chunkEnd;
    }
    return -1;
}

/** Human-readable description of a close reason — for error messages. */
export function describeCloseReason(reason: Http1CloseReason): string {
    switch (reason.kind) {
        case "client_close":
            return "client closed";
        case "remote_close":
            return "remote closed";
        case "error":
            return `error: ${reason.error.message}`;
        case "redirect_jump":
            return `redirect to ${reason.to}`;
        case "desynchronised":
            return `desynchronised: ${reason.error.message}`;
        default:
            return assertNever(reason);
    }
}

/** Yield the bytes of a single buffer as an `AsyncIterable` (one chunk). */
export function chunkIterable(buf: Uint8Array): AsyncIterable<Uint8Array> {
    let yielded = false;
    return {
        [Symbol.asyncIterator]() {
            return {
                next(): Promise<IteratorResult<Uint8Array>> {
                    if (buf.length === 0 || yielded) {
                        return Promise.resolve({ value: undefined, done: true });
                    }
                    yielded = true;
                    return Promise.resolve({ value: buf, done: false });
                },
            };
        },
    };
}

/** Collect all chunks of an async byte stream into one contiguous buffer. */
export async function materialize(stream: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of stream) {
        chunks.push(chunk);
        total += chunk.length;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
    }
    return out;
}

/**
 * Collect ALL `set-cookie` header values (case-insensitive) in wire order.
 *
 * Before issue #43 this scanned the flat record, which held at most one
 * `set-cookie` entry (last-wins) — a server setting `session` + `csrf`
 * cookies silently dropped one. The parsed container now keeps the ordered
 * pair list, so each header line's value is collected verbatim, never
 * comma-joined (Set-Cookie values contain dates with commas).
 */
export function collectSetCookie(headers: ParsedHeaders): string[] {
    return [...headers.getHeaderValues("set-cookie")];
}
