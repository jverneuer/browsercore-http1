/**
 * HTTP/1.1 message parser and serializer.
 *
 * Pure protocol logic — no I/O. Takes and returns `Uint8Array` so it can be
 * tested in isolation and composed over any byte stream.
 */

import {
    type HeaderCasing,
    type HttpRequest,
    type HttpResponse,
    type ParsedHeaderPair,
    type ParsedHeaders,
    ParsedHeadersImpl,
} from "./types.js";
import {
    ConflictingContentLengthError,
    InvalidResponseError,
    ChunkEncodingError,
    UnsupportedTransferEncodingError,
} from "./errors.js";
import { assertNever, decodeAscii, consumeTrailers } from "./utils.js";

/** The start-line of an HTTP/1.1 message — discriminated by direction. */
export type StartLine =
    | { readonly kind: "request"; readonly method: string; readonly target: string; readonly version: string }
    | { readonly kind: "status"; readonly version: string; readonly statusCode: number; readonly statusText: string };

/**
 * Parsed headers — flat last-wins view plus `getHeaderValues()` for
 * multi-value fidelity (see {@link ParsedHeaders}).
 */
export type Headers = ParsedHeaders;

/** Parse result for a response — includes bytes consumed so the caller can drain. */
export interface ParseResponseResult {
    readonly response: HttpResponse;
    readonly bytesConsumed: number;
}

/**
 * The transfer-encoding framing decision for one response
 * (RFC 9112 §6.1/§6.3).
 *
 * This is THE single source of truth shared by the connection's framing
 * classifier and `parseResponse`. Before it existed the two stages
 * disagreed — the classifier gave content-length precedence while the parser
 * decoded chunked — so a response carrying BOTH headers was framed one way
 * and decoded the other, mis-framing the message and desyncing keep-alive
 * (RFC 9112 §6.3 rule 3: Transfer-Encoding overrides Content-Length).
 */
export type TransferEncodingFraming =
    /** No `transfer-encoding` header — content-length or close-delimiting frames the body. */
    | { readonly kind: "absent" }
    /** The final coding is `chunked` (case-insensitive) — chunk framing delimits the body. */
    | { readonly kind: "chunked" }
    /**
     * A transfer coding this client cannot decode is present. The body's end
     * cannot be determined safely — the message must be rejected
     * (`UnsupportedTransferEncodingError`), never re-framed.
     */
    | { readonly kind: "unsupported"; readonly coding: string };

/**
 * Decide how a `transfer-encoding` header value frames the response body.
 *
 * Rules (RFC 9112 §6.1/§6.3): only a FINAL `chunked` coding frames the
 * message chunked; that is also the only transfer coding an HTTP/1.1
 * recipient can decode. Anything else — `gzip`, `identity`, an empty value,
 * or a list where chunked is not final (`chunked, gzip`) — is unsupported,
 * because the last coding is what delimits the body. `chunked, chunked` is
 * rejected too: RFC 9112 §6.1 forbids applying chunked more than once, and
 * decoding a single layer would silently leave the inner chunk framing as
 * garbage bytes inside the body. The `headerValue` is the JOINED multi-line
 * field value (see {@link joinedTransferEncoding}), so duplicate lines count
 * toward this decision exactly as a comma list on one line would.
 *
 * Consumed by `parseResponse` and by the connection's framing classifier —
 * both call this function, so they cannot disagree.
 */
export function classifyTransferEncoding(headerValue: string | undefined): TransferEncodingFraming {
    if (headerValue === undefined) {
        return { kind: "absent" };
    }
    const codings = headerValue
        .split(",")
        .map((token) => token.trim().toLowerCase())
        .filter((token) => token !== "");
    // split always yields at least one element; the filter can empty the list
    // (e.g. an empty header value), and an empty list has no final coding.
    const finalCoding = codings.at(-1);
    const chunkedCount = codings.filter((coding) => coding === "chunked").length;
    if (finalCoding === "chunked" && chunkedCount === 1) {
        return { kind: "chunked" };
    }
    return { kind: "unsupported", coding: headerValue.trim() };
}

/**
 * The content-length framing decision for one response (RFC 9112 §6.3
 * rule 4).
 *
 * Like {@link classifyTransferEncoding}, this is ONE decision consumed by
 * both framing stages: duplicated `content-length` lines whose values do not
 * agree on one non-negative decimal integer are a MUST-reject — resolving
 * them by first-wins or last-wins luck slices the body with one number while
 * the wire holds another, and the remainder lands in the keep-alive buffer
 * for the next request.
 */
export type ContentLengthFraming =
    /** No `content-length` header — close-delimiting frames the body. */
    | { readonly kind: "absent" }
    /** Every line agrees on one non-negative decimal byte count. */
    | { readonly kind: "length"; readonly length: number }
    /** The lines disagree (or a value is not a valid decimal length). */
    | { readonly kind: "conflicting"; readonly values: readonly string[] };

/**
 * Decide how repeated `content-length` header values frame the body.
 *
 * RFC 9112 §6.3 rule 4 grammar: the field value is `1*DIGIT`. `Number()` is
 * LOOSER than that grammar — it accepts `0x10` (→ 16), `+5` (→ 5), `5e0`
 * (→ 5) and `""` (→ 0) — so every value must match `1*DIGIT` exactly before
 * the values are compared. An off-grammar value cannot delimit a body and
 * rejects with the same typed error family as disagreeing values
 * (`ConflictingContentLengthError`, RFC 9112 §6.3 rule 4: an unrecoverable
 * error). Values that ARE valid agree as DECIMAL numbers, so `5` and `05`
 * are the same length ("the same, decimal values").
 *
 * Empty values never reach here: both extraction stages (the byte-level scan
 * in connection-helpers and {@link joinedContentLengthValues}) drop
 * value-less `content-length:` lines before the decision. RFC reading chosen
 * deliberately: a field line whose value is empty after trimming (RFC 9112
 * §5.2 permits an empty field-value) carries NO length claim, so it is
 * treated as absent — a lone `content-length:` line close-delimits the
 * message, and a `5` line beside an empty line frames the body with `5` —
 * never zero-length, which `Number("")` would have produced.
 *
 * `values` are the verbatim (trimmed) header values across every
 * `content-length` line — see {@link joinedContentLengthValues} for the
 * parser side and `extractContentLengthValues` (connection-helpers) for the
 * classifier side.
 */
export function classifyContentLength(values: readonly string[]): ContentLengthFraming {
    if (values.length === 0) {
        return { kind: "absent" };
    }
    // content-length = 1*DIGIT — no sign, no exponent, no radix prefix.
    if (!values.every((value) => /^\d+$/u.test(value))) {
        return { kind: "conflicting", values };
    }
    const numbers = values.map(Number);
    const length = numbers[0];
    const agreed = length !== undefined && numbers.every((n) => n === length);
    if (agreed && length !== undefined) {
        return { kind: "length", length };
    }
    return { kind: "conflicting", values };
}

/**
 * The `transfer-encoding` field as ONE joined value over every line in the
 * parsed header block (RFC 9112 §5.3 — a field's values may arrive on
 * multiple lines). `getHeaderValues` sees ALL of them, so nothing hides
 * behind the flat record's last-wins `get()` — two lines reading `chunked`
 * then `gzip` must classify as `chunked, gzip` (unsupported), not as
 * `chunked`. The classifier's byte-level extraction
 * (`extractTransferEncoding`, connection-helpers) produces the same join, and
 * both feed {@link classifyTransferEncoding} — one decision, one input shape.
 */
export function joinedTransferEncoding(headers: ParsedHeaders): string | undefined {
    const values = headers.getHeaderValues("transfer-encoding").filter((value) => value !== "");
    return values.length === 0 ? undefined : values.join(", ");
}

/**
 * Every `content-length` value in the parsed header block, verbatim
 * (trimmed), for {@link classifyContentLength} — the multi-value mirror of
 * {@link joinedTransferEncoding} for the length decision (RFC 9112 §6.3
 * rule 4). The classifier's byte-level extraction
 * (`extractContentLengthValues`, connection-helpers) produces the same array.
 */
export function joinedContentLengthValues(headers: ParsedHeaders): string[] {
    return headers.getHeaderValues("content-length").filter((value) => value !== "");
}

/**
 * Options narrowing what `parseResponse` may assume about the message.
 */
export interface ParseResponseOptions {
    /**
     * The caller has established (RFC 9110 §9.3.3 / RFC 9112 §6.3) that this
     * message is terminated by its header block — a response to HEAD, or a
     * 1xx/204/304 response. Body framing is then skipped entirely: the
     * transfer-encoding/content-length headers such a response carries
     * describe what an equivalent GET would carry, never this message, so a
     * hostile `transfer-encoding: gzip` must not derail a header-only drain
     * with {@link UnsupportedTransferEncodingError}. The caller passes only
     * the terminated message's bytes (the connection pre-slices the buffer).
     */
    readonly headerTerminated?: boolean;
}

/**
 * Client-hint names `title` mode leaves lowercase, matching Chromium.
 *
 * Chromium defines its client-hint names in lowercase
 * (`services/network/public/cpp/client_hints.h`, `kClientHintToNameMap`) and
 * serializes request header keys verbatim (`net/http/http_request_headers.cc`,
 * `HttpRequestHeaders::ToString`), while its standard-header constants are
 * Title-Cased per token (`net/http/http_request_headers.h`) and `Sec-Fetch-*`
 * is Title-Cased per token too (`services/network/sec_header_helpers.cc`).
 * The set holds the three client hints browsercore profiles send.
 */
const CLIENT_HINT_LOWERCASE_NAMES: ReadonlySet<string> = new Set([
    "sec-ch-ua",
    "sec-ch-ua-mobile",
    "sec-ch-ua-platform",
]);

function capitalizeToken(token: string): string {
    return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
}

/**
 * Format a header field name according to the requested casing mode.
 *
 * - `lowercase` — RFC 7230 §3.2 convention; matches `node:http` (default).
 * - `title` — capitalize the first letter of every dash-separated token and
 *   lowercase the rest of each token, mirroring the mixed-case header names
 *   real browsers emit over HTTP/1.1 (`Content-Type`, `Accept-Language`,
 *   `Upgrade-Insecure-Requests`). The Chromium client-hint family
 *   (`sec-ch-ua`, `sec-ch-ua-mobile`, `sec-ch-ua-platform`) is the documented
 *   exception and stays lowercase.
 * - `original` — name returned verbatim, exactly as stored by the caller.
 *
 * The `default` arm uses {@link assertNever} so adding a new {@link HeaderCasing}
 * variant forces this function to compile-error until handled.
 */
export function formatHeaderName(name: string, mode: HeaderCasing = "lowercase"): string {
    switch (mode) {
        case "lowercase":
            return name.toLowerCase();
        case "title": {
            const lowered = name.toLowerCase();
            if (CLIENT_HINT_LOWERCASE_NAMES.has(lowered)) {
                return lowered;
            }
            return lowered
                .split("-")
                .map((token) => capitalizeToken(token))
                .join("-");
        }
        case "original":
            return name;
        default:
            return assertNever(mode);
    }
}

/**
 * Serialize an HTTP/1.1 request into wire bytes.
 *
 * Produces `request-line CRLF headers CRLF body` per RFC 7230. The body is
 * appended verbatim — chunking and content-length are the caller's concern.
 *
 * Header field names are cased per {@link HttpRequest.headerCasing}
 * (default `lowercase`). Headers iterate in `Map` insertion order so callers
 * control the on-the-wire ordering.
 */
export function serializeRequest(req: HttpRequest): Uint8Array {
    const lines: string[] = [`${req.method} ${req.url} HTTP/1.1`];
    const casing: HeaderCasing = req.headerCasing ?? "lowercase";
    for (const [name, value] of req.headers) {
        lines.push(`${formatHeaderName(name, casing)}: ${value}`);
    }
    lines.push("", "");
    const headerBytes = new TextEncoder().encode(lines.join("\r\n"));
    switch (req.body.kind) {
        case "empty":
            return new Uint8Array(headerBytes);
        case "bytes": {
            const out = new Uint8Array(headerBytes.length + req.body.data.length);
            out.set(new Uint8Array(headerBytes), 0);
            out.set(req.body.data, headerBytes.length);
            return out;
        }
        default:
            return assertNever(req.body);
    }
}

/**
 * Parse a raw HTTP/1.1 response from a buffer.
 *
 * Returns the parsed response plus the number of bytes consumed so the caller
 * can drain the buffer before the next message (keep-alive).
 *
 * The body's framing follows the shared `classifyTransferEncoding` and
 * `classifyContentLength` decisions — the same ones the connection's framing
 * classifier applies over the same joined multi-value extractions — so a
 * response carrying both `transfer-encoding` and `content-length` is sliced
 * chunked (Transfer-Encoding overrides Content-Length, RFC 9112 §6.3), a
 * response with a non-chunked final coding is rejected, and duplicated
 * `content-length` lines whose values disagree are rejected, never silently
 * re-framed or resolved by first-wins/last-wins luck.
 *
 * @throws {InvalidResponseError} if the bytes cannot be parsed as a response.
 * @throws {UnsupportedTransferEncodingError} if the transfer-encoding's final
 *     coding is not chunked (unless `headerTerminated` skips body framing).
 * @throws {ConflictingContentLengthError} if `content-length` values disagree
 *     (unless `headerTerminated` skips body framing).
 */
export function parseResponse(buf: Uint8Array, options?: ParseResponseOptions): ParseResponseResult {
    const text = decodeAscii(buf, 0, buf.length);
    const headerEnd = text.indexOf("\r\n\r\n");
    if (headerEnd === -1) {
        throw new InvalidResponseError(text.slice(0, 120));
    }
    const headerSection = text.slice(0, headerEnd);
    const bodyStart = headerEnd + 4;
    // The status line ends at the first CRLF; the rest are header-field lines.
    // (split always returns a non-empty array, so indexing is safe at runtime.)
    const firstLineEnd = headerSection.indexOf("\r\n");
    const statusLine = firstLineEnd >= 0 ? headerSection.slice(0, firstLineEnd) : headerSection;
    const statusMatch = /^HTTP\/\d\.\d\s+(\d{3})\s+(.*)$/u.exec(statusLine);
    if (statusMatch === null) {
        throw new InvalidResponseError(text.slice(0, 120));
    }
    // The regex groups always participate when the match succeeds.
    const statusCodeStr = statusMatch[1] ?? "0";
    const statusText = statusMatch[2] ?? "";
    const statusCode = Number(statusCodeStr);
    // The regex captures exactly three digits (000-999); reject anything below
    // the valid 100-999 range. The > 999 arm is unreachable but kept defensive.
    if (statusCode < 100 || statusCode > 999) {
        throw new InvalidResponseError(text.slice(0, 120));
    }
    // The ordered pair list is the fidelity source — duplicates are preserved
    // in wire order (issue #43); the flat last-wins record is derived from it
    // inside ParsedHeadersImpl. Collapsing here (the old `Map.set` loop) would
    // make multi-`Set-Cookie` fidelity impossible above this layer.
    const pairs: ParsedHeaderPair[] = [];
    for (const line of headerSection.split("\r\n").slice(1)) {
        const colon = line.indexOf(":");
        if (colon === -1) {
            continue;
        }
        const name = line.slice(0, colon).trim().toLowerCase();
        const value = line.slice(colon + 1).trim();
        pairs.push({ name, value });
    }
    const headers = new ParsedHeadersImpl(pairs);
    let body: Uint8Array;
    if (options?.headerTerminated === true) {
        // Header-terminated message (HEAD/1xx/204/304): its framing headers
        // describe an equivalent GET, never this message — body framing is
        // not consulted and cannot throw. The connection hands only the
        // terminated message's bytes here, so the remainder is empty.
        body = buf.slice(bodyStart);
    } else {
        const transferFraming = classifyTransferEncoding(joinedTransferEncoding(headers));
        switch (transferFraming.kind) {
            case "chunked":
                // Chunked decoding is handled by parseChunkedEncoding — here we
                // just return the raw body bytes for the caller to feed
                // through that. Chunked wins over content-length (RFC 9112
                // §6.3) — the classifier frames the same bytes the same way.
                body = buf.slice(bodyStart);
                break;
            case "absent": {
                const clFraming = classifyContentLength(joinedContentLengthValues(headers));
                switch (clFraming.kind) {
                    case "length":
                        body = buf.slice(bodyStart, bodyStart + clFraming.length);
                        break;
                    case "conflicting":
                        // The classifier consults the SAME decision over the
                        // SAME joined values, so both stages reject together —
                        // duplicated lengths are never resolved by first-wins
                        // or last-wins luck (that disagreement sliced the body
                        // short and left the remainder for the next request).
                        throw new ConflictingContentLengthError(clFraming.values);
                    case "absent":
                        body = buf.slice(bodyStart);
                        break;
                    default:
                        return assertNever(clFraming);
                }
                break;
            }
            case "unsupported":
                // The framing classifier consults the SAME decision, so both
                // stages reject together — a body that cannot be delimited
                // safely is never silently re-framed as content-length or
                // close-delimited (that disagreement was the mis-framing bug).
                throw new UnsupportedTransferEncodingError(transferFraming.coding);
            default:
                return assertNever(transferFraming);
        }
    }
    const response: HttpResponse = {
        statusCode,
        statusText,
        headers,
        body,
    };
    const bytesConsumed = bodyStart + body.length;
    return { response, bytesConsumed };
}

/**
 * Decode a chunked transfer-encoding body stream.
 *
 * Reads from an `AsyncIterable<Uint8Array>` of the raw body bytes (after the
 * headers) and yields the decoded content bytes chunk by chunk. Parses the
 * hex chunk-size line (with optional `;` extensions), verifies the per-chunk
 * `CRLF`, and stops at the terminating zero chunk — consuming any optional
 * trailers and the final blank line.
 *
 * Streaming: a chunk is yielded as soon as its full `size + CRLF` is available
 * in the buffer, so a producer can pipe network bytes through without buffering
 * the whole body.
 *
 * @throws {ChunkEncodingError} (with `offset`) if a chunk is malformed.
 */
export async function* parseChunkedEncoding(stream: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
    // Bytes buffered from the stream but not yet parsed into a complete chunk.
    let buffer = new Uint8Array(0);
    // Total body bytes consumed so far — reported as the error offset.
    let consumed = 0;

    const append = (chunk: Uint8Array): void => {
        if (chunk.length === 0) {
            return;
        }
        const next = new Uint8Array(buffer.length + chunk.length);
        next.set(buffer, 0);
        next.set(chunk, buffer.length);
        buffer = next;
    };

    // Find the next `CRLF` at or after `start`; return the index of the `CR`.
    const findCrlf = (start: number): number => {
        for (let i = start; i + 1 < buffer.length; i++) {
            if (buffer[i] === 0x0d && buffer[i + 1] === 0x0a) {
                return i;
            }
        }
        return -1;
    };

    for await (const chunk of stream) {
        append(chunk);
        // Emit as many complete chunks as the buffer currently holds.
        // Loop because a single pushed chunk may contain several full chunks.
        drain:
        while (true) {
            const lineEnd = findCrlf(0);
            if (lineEnd === -1) {
                break drain; // Need more bytes for the size line.
            }

            const sizeLine = decodeAscii(buffer, 0, lineEnd);
            // chunk-size [ ";" chunk-ext ] — hex digits then optional extension.
            // exec returns null (not undefined) when there is no match.
            if (!/^[0-9a-fA-F]+(?:;[^\r\n]*)?$/u.test(sizeLine)) {
                throw new ChunkEncodingError(consumed);
            }
            const size = Number.parseInt(sizeLine, 16);
            const dataStart = lineEnd + 2;

            if (size === 0) {
                // Terminating chunk is just `0\r\n`; optional trailers + a final
                // blank line follow. dataStart points past the `0\r\n`.
                const trailerEnd = consumeTrailers(buffer, dataStart);
                if (trailerEnd === -1) {
                    break drain; // Need more bytes for trailers.
                }
                consumed += trailerEnd;
                return;
            }

            const dataEnd = dataStart + size;
            const chunkEnd = dataEnd + 2; // trailing CRLF after the chunk data

            if (chunkEnd > buffer.length) {
                break drain; // Need more data bytes.
            }

            // The two bytes after the chunk data must be the required CRLF.
            if (buffer[dataEnd] !== 0x0d || buffer[dataEnd + 1] !== 0x0a) {
                throw new ChunkEncodingError(consumed + dataEnd);
            }

            yield buffer.slice(dataStart, dataEnd);
            consumed += chunkEnd;
            buffer = buffer.slice(chunkEnd);
        }
    }

    // Stream ended before the terminating zero chunk arrived.
    throw new ChunkEncodingError(consumed);
}
