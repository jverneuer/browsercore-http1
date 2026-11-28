import { describe, expect, it } from "vitest";
import { FakeTransportBase } from "./test-helpers.js";
import { connectHttp1 } from "../src/connection.js";
import {
    ConnectionClosedError,
    ConflictingContentLengthError,
    InformationalResponseHookError,
    InvalidResponseError,
    SwitchingProtocolsError,
    TooManyInformationalResponsesError,
    UnsupportedTransferEncodingError,
} from "../src/errors.js";
import { classifyContentLength, classifyTransferEncoding, joinedContentLengthValues, parseResponse } from "../src/message.js";
import { extractContentLengthValues } from "../src/connection-helpers.js";
import { ParsedHeadersImpl } from "../src/types.js";
import type { Http1Connection, HttpResponse, InformationalResponseHook, HttpRequest } from "../src/types.js";

/**
 * Interim (1xx) response skipping and Transfer-Encoding-overrides-Content-Length
 * framing — the two defects where the connection's two framing stages (the
 * framing classifier and `parseResponse`) could disagree or resolve too early:
 *
 * - A response carrying BOTH `content-length` and `transfer-encoding: chunked`
 *   was framed by content-length while being decoded chunked (RFC 9112 §6.3
 *   rule 3 says Transfer-Encoding wins).
 * - A `103 Early Hints` / `100 Continue` interim response was resolved as if
 *   it were the final response, leaving the real final response buffered for
 *   the NEXT request on the keep-alive connection — a response mix-up.
 *
 * The outcomes that leave the stream mid-message (unsupported transfer-
 * encoding, conflicting content-length, `101`, too many interims, a throwing
 * hook) now ABANDON the connection: it goes terminal (`closed` with a
 * `desynchronised` reason) so the poisoned bytes can never be delivered to a
 * later request. `expectAbandoned` pins that on every such test.
 *
 * Every test drives the REAL Http1ConnectionImpl through `request()` with a
 * hand-driven fake transport emitting real `data`/`close` events; every await
 * is bounded by the per-test 2 s timeout.
 */

/**
 * A transport the test drives by hand — push bytes and close events on its own
 * schedule, exactly as a real socket would deliver them.
 *
 * Composes an injected EventProvider (via FakeTransportBase) rather than
 * extending node:events — matches the production Transport pattern.
 */
class HandTransport extends FakeTransportBase {
    public readonly written: Uint8Array[] = [];
    /** How many reads the connection has been given — one per `pushData`. */
    private readsGiven = 0;

    public constructor() {
        super("hand");
    }

    public override async write(data: Uint8Array): Promise<void> {
        this.written.push(data);
    }

    /** Emit a `data` event synchronously — one transport read delivered. */
    public pushData(chunk: Uint8Array): void {
        this.readsGiven += 1;
        this.events.emit("data", chunk);
    }

    /** Transport reads performed so far (each `pushData` delivers one `data` event). */
    public get reads(): number {
        return this.readsGiven;
    }

    /** Emit a `close` event without going through the graceful close handshake. */
    public closeRemote(): void {
        this.events.emit("close", false);
    }
}

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);

/** Yield to the event loop so pending microtasks (promise continuations) drain. */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Build a raw HTTP/1.1 response. `statusLine` is verbatim so tests pin the
 * exact wire bytes (status text matters for the 100/101/103 cases).
 */
function rawResponse(statusLine: string, headers: Record<string, string>, body = ""): Uint8Array {
    const lines = [statusLine];
    for (const [name, value] of Object.entries(headers)) {
        lines.push(`${name}: ${value}`);
    }
    lines.push("", "");
    return enc(`${lines.join("\r\n")}${body}`);
}

const CONTINUE = rawResponse("HTTP/1.1 100 Continue", {});
const EARLY_HINTS = rawResponse("HTTP/1.1 103 Early Hints", { link: "</early.css>; rel=preload" });
const FINAL_OK = rawResponse("HTTP/1.1 200 OK", { "content-length": "2" }, "ok");
const FINAL_CREATED = rawResponse("HTTP/1.1 201 Created", { "content-length": "3" }, "new");

const getReq = (url = "/", hook?: InformationalResponseHook): HttpRequest => ({
    method: "GET",
    url,
    headers: new Map([["host", "example.com"]]),
    body: { kind: "empty" as const },
    // Spread only when present so the no-hook requests stay field-identical
    // to requests issued elsewhere in the suite.
    ...(hook === undefined ? {} : { onInformationalResponse: hook }),
});

const headReq = (url = "/resource"): HttpRequest => ({
    method: "HEAD",
    url,
    headers: new Map([["host", "example.com"]]),
    body: { kind: "empty" as const },
});

/**
 * Capture the typed rejection of a pending request. The per-test timeout
 * bounds every await in this file: a regression that hangs (instead of
 * rejecting) fails the test, it cannot stall the suite.
 */
async function rejectionOf(pending: Promise<unknown>): Promise<Error> {
    return pending.then(
        (): Error => {
            throw new Error("expected the pending request to reject, but it resolved");
        },
        (reason: unknown): Error => {
            if (reason instanceof Error) {
                return reason;
            }
            throw new Error(`expected an Error rejection, got: ${String(reason)}`);
        },
    );
}

/**
 * Pin the abandonment contract shared by every desynchronising outcome
 * (unsupported transfer-encoding, conflicting content-length, `101`, too many
 * interims, a throwing hook): the connection went terminal, a following
 * `request()` is REFUSED (naming the `desynchronised` reason) without
 * anything being written, and no stray bytes of the poisoned exchange can be
 * delivered to any later request — because no later request is ever served.
 *
 * Before the abandonment fix, the follow-up request here RESOLVED with the
 * poisoned exchange's own final response.
 */
async function expectAbandoned(
    conn: Http1Connection,
    transport: HandTransport,
    writtenSoFar: number,
): Promise<void> {
    expect(conn.state.state).toBe("closed");
    const laterError = await rejectionOf(conn.request(getReq("/after-desync")));
    // Typed per code-standards §16: a request refused on an already-closed
    // connection rejects with ConnectionClosedError — bytesReceived 0 is the
    // "this connection is closed; a new one is needed" signal @browsercore/
    // fetch keys its retry on — never a bare Error.
    expect(laterError).toBeInstanceOf(ConnectionClosedError);
    const closedError = laterError as ConnectionClosedError;
    expect(closedError.kind).toBe("ConnectionClosedError");
    expect(closedError.bytesReceived).toBe(0);
    expect(laterError.message).toContain("desynchronised");
    expect(transport.written.length).toBe(writtenSoFar);
}

describe("classifyTransferEncoding — the one transfer-encoding framing decision", () => {
    it("is absent when no transfer-encoding header exists", () => {
        expect(classifyTransferEncoding(undefined)).toEqual({ kind: "absent" });
    });

    it("frames a final chunked coding as chunked, case-insensitively", () => {
        expect(classifyTransferEncoding("chunked")).toEqual({ kind: "chunked" });
        expect(classifyTransferEncoding("Chunked")).toEqual({ kind: "chunked" });
        expect(classifyTransferEncoding("  gzip , chunked  ")).toEqual({ kind: "chunked" });
    });

    it("rejects a non-chunked final coding as unsupported", () => {
        expect(classifyTransferEncoding("gzip")).toEqual({ kind: "unsupported", coding: "gzip" });
        expect(classifyTransferEncoding("identity")).toEqual({ kind: "unsupported", coding: "identity" });
        // chunked not LAST: the final coding delimits the body, so this is
        // not a chunked message.
        expect(classifyTransferEncoding("chunked, gzip")).toEqual({
            kind: "unsupported",
            coding: "chunked, gzip",
        });
        expect(classifyTransferEncoding("")).toEqual({ kind: "unsupported", coding: "" });
    });

    it("rejects a repeated chunked coding — decoding one layer would corrupt the body", () => {
        // RFC 9112 §6.1 forbids applying chunked more than once; accepting the
        // framing would leave the inner chunk framing as garbage bytes in the
        // decoded body — silent corruption, never acceptable.
        expect(classifyTransferEncoding("chunked, chunked")).toEqual({
            kind: "unsupported",
            coding: "chunked, chunked",
        });
    });
});

describe("classifyContentLength — the one content-length framing decision", () => {
    it("is absent when no content-length values exist", () => {
        expect(classifyContentLength([])).toEqual({ kind: "absent" });
    });

    it("accepts a single valid decimal length", () => {
        expect(classifyContentLength(["5"])).toEqual({ kind: "length", length: 5 });
    });

    it("accepts duplicates that agree on the same decimal value — `5` and `05` are equal", () => {
        // RFC 9112 §6.3 rule 4: "the same, decimal values" — comparison is
        // numeric, so zero-padded duplicates are legal.
        expect(classifyContentLength(["5", "5"])).toEqual({ kind: "length", length: 5 });
        expect(classifyContentLength(["5", "05"])).toEqual({ kind: "length", length: 5 });
    });

    it("rejects duplicates that disagree on the byte count", () => {
        // The adversarial probe: two lines, two numbers — first-wins and
        // last-wins each slice a different body.
        expect(classifyContentLength(["5", "3"])).toEqual({
            kind: "conflicting",
            values: ["5", "3"],
        });
    });

    it("rejects values that are not non-negative decimal integers at all", () => {
        // A value that cannot delimit a body (`abc`, a fraction, a negative
        // number) makes the set unframeable even when it is the only line.
        expect(classifyContentLength(["abc"]).kind).toBe("conflicting");
        expect(classifyContentLength(["3.5"]).kind).toBe("conflicting");
        expect(classifyContentLength(["-1"]).kind).toBe("conflicting");
    });

    it("rejects off-grammar values that Number() would silently accept", () => {
        // RFC 9112 §6.3 rule 4 grammar: content-length = 1*DIGIT. Number() is
        // LOOSER — 0x10 → 16, +5 → 5, 5e0 → 5 — so each of these must be
        // rejected as unframeable, not parsed into some other byte count.
        expect(classifyContentLength(["0x10"])).toEqual({
            kind: "conflicting",
            values: ["0x10"],
        });
        expect(classifyContentLength(["+5"]).kind).toBe("conflicting");
        expect(classifyContentLength(["5e0"]).kind).toBe("conflicting");
    });
});

describe("conflicting content-length values (RFC 9112 §6.3 rule 4)", () => {
    it("(parser) rejects duplicate content-length lines with different values", () => {
        const raw = "HTTP/1.1 200 OK\r\ncontent-length: 5\r\ncontent-length: 3\r\n\r\nhello";
        let caught: unknown;
        try {
            parseResponse(enc(raw));
        } catch (cause: unknown) {
            caught = cause;
        }
        expect(caught).toBeInstanceOf(ConflictingContentLengthError);
        expect((caught as ConflictingContentLengthError).values).toEqual(["5", "3"]);
        expect((caught as ConflictingContentLengthError).message).toContain("5, 3");
    });

    it("(parser) rejects an off-grammar content-length value Number() would accept", () => {
        const raw = "HTTP/1.1 200 OK\r\ncontent-length: 0x10\r\n\r\nbody";
        let caught: unknown;
        try {
            parseResponse(enc(raw));
        } catch (cause: unknown) {
            caught = cause;
        }
        expect(caught).toBeInstanceOf(ConflictingContentLengthError);
        expect((caught as ConflictingContentLengthError).values).toEqual(["0x10"]);
    });

    it("rejects duplicated content-length at the connection and abandons it", async () => {
        // The review probe: the old classifier took the first value while the
        // parser took the last — the body was sliced to 3 bytes and "lo" was
        // left buffered for the next request, which then failed. Both stages
        // now reject together over the same joined values, and the poisoned
        // message can never reach a later request.
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        const rejection = rejectionOf(pending);
        await flush();

        transport.pushData(enc("HTTP/1.1 200 OK\r\ncontent-length: 5\r\ncontent-length: 3\r\n\r\nhello"));
        await flush();

        const error = await rejection;
        expect(error).toBeInstanceOf(ConflictingContentLengthError);
        const conflicting = error as ConflictingContentLengthError;
        expect(conflicting.kind).toBe("ConflictingContentLengthError");
        expect(conflicting.values).toEqual(["5", "3"]);
        expect(error.message).toContain("content-length");
        await expectAbandoned(conn, transport, 1);
        await conn.close();
    }, 2000);

    it("rejects an off-grammar `+5` content-length at the connection and abandons it", async () => {
        // Number() accepts "+5"; the wire grammar is 1*DIGIT — this must
        // reject at framing time (before any body byte is consumed), not be
        // parsed into a 5-byte body.
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        const rejection = rejectionOf(pending);
        await flush();

        transport.pushData(enc("HTTP/1.1 200 OK\r\ncontent-length: +5\r\n\r\nhello"));
        await flush();

        const error = await rejection;
        expect(error).toBeInstanceOf(ConflictingContentLengthError);
        expect((error as ConflictingContentLengthError).values).toEqual(["+5"]);
        await expectAbandoned(conn, transport, 1);
        await conn.close();
    }, 2000);

    it("treats a value-less content-length line as absent — `5` beside an empty line frames with 5", async () => {
        // RFC reading (stated in classifyContentLength's doc): a field line
        // whose value is empty after trimming (RFC 9112 §5.2 permits an empty
        // field-value) carries NO length claim, so both stages drop it BEFORE
        // the decision — the pair `5` + `` frames the body with `5`. It is
        // never read as 0, which Number("") would have produced.
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        const first = conn.request(getReq("/a"));
        await flush();

        transport.pushData(enc("HTTP/1.1 200 OK\r\ncontent-length: 5\r\ncontent-length:\r\n\r\nhello"));
        await flush();

        const response = await first;
        expect(response.statusCode).toBe(200);
        expect(dec(response.body)).toBe("hello");

        const second = conn.request(getReq("/b"));
        await flush();
        transport.pushData(FINAL_CREATED);
        await flush();
        expect(dec((await second).body)).toBe("new");
        expect(transport.written.length).toBe(2);
        await conn.close();
    }, 2000);

    it("close-delimits a lone value-less content-length line", async () => {
        // Empty-only: no length claim at all → RFC 9112 §6.3's no-framing
        // fallback — the close delimits the body. (Zero-length framing would
        // have hung the read or truncated the body.)
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        await flush();

        transport.pushData(enc("HTTP/1.1 200 OK\r\ncontent-length:\r\n\r\nstreamed"));
        await flush();
        transport.closeRemote();

        const response = await pending;
        expect(response.statusCode).toBe(200);
        expect(dec(response.body)).toBe("streamed");
        await conn.close();
    }, 2000);

    it("keeps value-less content-length lines invisible at BOTH stages", () => {
        // Stage agreement: the byte-level scan and the parsed multi-value view
        // must both drop the empty line, or one stage would close-delimit
        // while the other frames zero-length.
        expect(extractContentLengthValues("HTTP/1.1 200 OK\r\ncontent-length:\r\n")).toEqual([]);
        expect(extractContentLengthValues("HTTP/1.1 200 OK\r\ncontent-length:   \r\n")).toEqual([]);
        expect(
            joinedContentLengthValues(
                new ParsedHeadersImpl([{ name: "content-length", value: "" }]),
            ),
        ).toEqual([]);
        // Trimmed values flow through the scan verbatim for the decision.
        expect(extractContentLengthValues("HTTP/1.1 200 OK\r\ncontent-length: 5 \r\n")).toEqual(["5"]);
    });

    it("accepts duplicate content-length lines with the same decimal value", async () => {
        // Same decimal value across two lines is legal (RFC 9112 §6.3 rule 4)
        // and must not trip the rejection: body framed once, five bytes.
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        const first = conn.request(getReq("/a"));
        await flush();

        transport.pushData(enc("HTTP/1.1 200 OK\r\ncontent-length: 5\r\ncontent-length: 05\r\n\r\nhello"));
        await flush();

        const response = await first;
        expect(response.statusCode).toBe(200);
        expect(dec(response.body)).toBe("hello");

        // Frame-sync preserved: the next request gets its own response.
        const second = conn.request(getReq("/b"));
        await flush();
        transport.pushData(FINAL_CREATED);
        await flush();
        expect(dec((await second).body)).toBe("new");
        expect(transport.written.length).toBe(2);
        await conn.close();
    }, 2000);
});

describe("parser agreement — parseResponse consults the same decision", () => {
    it("slices the raw chunked body when transfer-encoding overrides content-length", () => {
        // Both headers present: chunked wins (RFC 9112 §6.3) — the raw chunk
        // framing is handed back for parseChunkedEncoding, exactly the bytes
        // the connection classifier frames as chunked.
        const raw = "HTTP/1.1 200 OK\r\ncontent-length: 3\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n";
        const { response, bytesConsumed } = parseResponse(enc(raw));
        expect(dec(response.body)).toBe("5\r\nhello\r\n0\r\n\r\n");
        expect(bytesConsumed).toBe(raw.length);
    });

    it("throws UnsupportedTransferEncodingError for a non-chunked final coding", () => {
        const raw = "HTTP/1.1 200 OK\r\ntransfer-encoding: gzip\r\n\r\njunk";
        expect(() => parseResponse(enc(raw))).toThrowError(UnsupportedTransferEncodingError);
    });

    it("throws even when a content-length is also present — TE overrides, it does not defer", () => {
        const raw = "HTTP/1.1 200 OK\r\ncontent-length: 4\r\ntransfer-encoding: gzip\r\n\r\njunk";
        let caught: unknown;
        try {
            parseResponse(enc(raw));
        } catch (cause: unknown) {
            caught = cause;
        }
        expect(caught).toBeInstanceOf(UnsupportedTransferEncodingError);
        expect((caught as UnsupportedTransferEncodingError).coding).toBe("gzip");
    });

    it("skips body framing entirely for a header-terminated message with lying framing headers", () => {
        // parseHeadersOnly's contract: a HEAD/1xx/204/304 message IS its
        // header block — a hostile `transfer-encoding: gzip` there describes
        // an equivalent GET and must not derail the header-only drain.
        const raw = "HTTP/1.1 200 OK\r\ntransfer-encoding: gzip\r\n\r\n";
        const { response, bytesConsumed } = parseResponse(enc(raw), { headerTerminated: true });
        expect(response.body.length).toBe(0);
        expect(bytesConsumed).toBe(raw.length);
    });
});

describe("Transfer-Encoding overrides Content-Length (RFC 9112 §6.3)", () => {
    it("(a) decodes the chunked body of a response carrying both headers and keeps the connection in sync", async () => {
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        const first = conn.request(getReq("/a"));
        await flush();

        // content-length: 3 LIES — the transfer-encoding's chunk framing is
        // what actually delimits this body. Honoring content-length would
        // under-consume (and hand the chunk decoder a truncated stream).
        transport.pushData(
            enc(
                "HTTP/1.1 200 OK\r\ncontent-length: 3\r\ntransfer-encoding: chunked\r\n\r\n7\r\nbrowser\r\n4\r\ncore\r\n0\r\n\r\n",
            ),
        );
        await flush();

        const response = await first;
        expect(response.statusCode).toBe(200);
        // Decoded from the CHUNK framing (11 bytes), not the 3-byte lie.
        expect(dec(response.body)).toBe("browsercore");

        // The chunked message was consumed exactly — the next request on the
        // keep-alive connection receives its own response, not leftovers.
        const second = conn.request(getReq("/b"));
        await flush();
        transport.pushData(FINAL_CREATED);
        await flush();
        const next = await second;
        expect(next.statusCode).toBe(201);
        expect(dec(next.body)).toBe("new");
        expect(transport.written.length).toBe(2);
        await conn.close();
    }, 2000);

    it("frames `gzip, chunked` as chunked — the final coding is what delimits the body", async () => {
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        await flush();

        transport.pushData(
            enc("HTTP/1.1 200 OK\r\ncontent-length: 3\r\ntransfer-encoding: gzip, chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n"),
        );
        await flush();

        const response = await pending;
        expect(response.statusCode).toBe(200);
        expect(dec(response.body)).toBe("hello");
        await conn.close();
    }, 2000);

    it("(b) rejects a `transfer-encoding: gzip` response at framing time, before any body byte is read", async () => {
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        // `settled` flips as soon as the request settles — the framing stage
        // must reject on the FIRST read, long before any close arrives.
        let settled = false;
        const pending = conn.request(getReq()).then(
            (response: HttpResponse): HttpResponse => {
                settled = true;
                return response;
            },
            (cause: unknown): never => {
                settled = true;
                throw cause;
            },
        );
        const rejection = rejectionOf(pending);
        await flush();

        // Headers ONLY: the classifier decides with zero body bytes on the
        // wire and zero prior reads.
        transport.pushData(enc("HTTP/1.1 200 OK\r\ntransfer-encoding: gzip\r\n\r\n"));
        await flush();

        // The CLASSIFIER rejected: settled after exactly ONE transport read.
        // This is the stage discriminator — if only the parser rejected (the
        // classifier's unsupported arm mutated back into a close-delimited
        // fallback), the request would still be waiting here and `reads` would
        // only grow as more data is pushed.
        expect(settled).toBe(true);
        expect(transport.reads).toBe(1);

        const error = await rejection;
        expect(error).toBeInstanceOf(UnsupportedTransferEncodingError);
        const unsupported = error as UnsupportedTransferEncodingError;
        expect(unsupported.kind).toBe("UnsupportedTransferEncodingError");
        expect(unsupported.coding).toBe("gzip");
        expect(error.message).toContain("transfer-encoding");
        expect(error.message).toContain("gzip");
        await expectAbandoned(conn, transport, 1);
        await conn.close();
    }, 2000);

    it("(b2) the gzip rejection also holds end-to-end when body bytes precede the close", async () => {
        // Stage-agreement companion to (b): with the full message on the wire
        // and a close arriving, the response must still reject typed — never
        // resolve as a close-delimited body of raw bytes (the old fallback).
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        const rejection = rejectionOf(pending);
        await flush();

        transport.pushData(enc("HTTP/1.1 200 OK\r\ntransfer-encoding: gzip\r\n\r\n0123456789"));
        await flush();
        transport.closeRemote();

        const error = await rejection;
        expect(error).toBeInstanceOf(UnsupportedTransferEncodingError);
        expect((error as UnsupportedTransferEncodingError).coding).toBe("gzip");
        await expectAbandoned(conn, transport, 1);
        await conn.close();
    }, 2000);

    it("rejects `chunked, gzip` — the final coding delimits, not the first", async () => {
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        const rejection = rejectionOf(pending);
        await flush();

        transport.pushData(enc("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked, gzip\r\n\r\njunk"));
        await flush();
        transport.closeRemote();

        const error = await rejection;
        expect(error).toBeInstanceOf(UnsupportedTransferEncodingError);
        expect((error as UnsupportedTransferEncodingError).coding).toBe("chunked, gzip");
        await expectAbandoned(conn, transport, 1);
        await conn.close();
    }, 2000);

    it("rejects `transfer-encoding: chunked` duplicated across two header lines", async () => {
        // RFC 9112 §5.3 lets a field's values arrive on separate lines; the
        // joined view sees "chunked, chunked" — chunked applied more than
        // once, which RFC 9112 §6.1 forbids. First-line-only extraction used
        // to frame this chunked and decode a SINGLE layer, leaving the inner
        // chunk framing as garbage bytes inside the body.
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        const rejection = rejectionOf(pending);
        await flush();

        transport.pushData(
            enc("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\ntransfer-encoding: chunked\r\n\r\n7\r\nbrowser"),
        );
        await flush();

        const error = await rejection;
        expect(error).toBeInstanceOf(UnsupportedTransferEncodingError);
        expect((error as UnsupportedTransferEncodingError).coding).toBe("chunked, chunked");
        await expectAbandoned(conn, transport, 1);
        await conn.close();
    }, 2000);

    it("rejects `transfer-encoding: chunked` + `transfer-encoding: gzip` lines — the join sees both", async () => {
        // Last-wins and first-wins views each hide one of the two lines and
        // would feed DIFFERENT values to the same decision; only the joined
        // view ("chunked, gzip") classifies it correctly as unsupported.
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        const rejection = rejectionOf(pending);
        await flush();

        transport.pushData(
            enc("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\ntransfer-encoding: gzip\r\n\r\njunk"),
        );
        await flush();

        const error = await rejection;
        expect(error).toBeInstanceOf(UnsupportedTransferEncodingError);
        expect((error as UnsupportedTransferEncodingError).coding).toBe("chunked, gzip");
        await expectAbandoned(conn, transport, 1);
        await conn.close();
    }, 2000);

    it("joins `gzip` + `chunked` lines into legitimate chunked framing", async () => {
        // The same value split across two lines is legal (RFC 9112 §5.3): the
        // joined "gzip, chunked" has chunked as the FINAL coding, so the
        // message is framed — and decoded — chunked.
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        const first = conn.request(getReq("/a"));
        await flush();

        transport.pushData(
            enc(
                "HTTP/1.1 200 OK\r\ntransfer-encoding: gzip\r\ntransfer-encoding: chunked\r\n\r\n7\r\nbrowser\r\n4\r\ncore\r\n0\r\n\r\n",
            ),
        );
        await flush();

        const response = await first;
        expect(response.statusCode).toBe(200);
        expect(dec(response.body)).toBe("browsercore");

        // Frame-sync preserved for the next request on the connection.
        const second = conn.request(getReq("/b"));
        await flush();
        transport.pushData(FINAL_CREATED);
        await flush();
        expect(dec((await second).body)).toBe("new");
        expect(transport.written.length).toBe(2);
        await conn.close();
    }, 2000);
});

describe("interim (1xx) responses are consumed and skipped (RFC 9110 §15.3)", () => {
    it("(c) delivers each request its own final response, in order, after a 103 Early Hints", async () => {
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        const first = conn.request(getReq("/a"));
        await flush();

        // Interim AND final arrive in one data event — the final response is
        // already buffered when the interim is processed, which is exactly
        // the case the old behaviour resolved backwards.
        transport.pushData(enc(dec(EARLY_HINTS) + dec(FINAL_OK)));
        await flush();

        const response = await first;
        expect(response.statusCode).toBe(200);
        expect(dec(response.body)).toBe("ok");
        // The final response carries its OWN headers — nothing from the 103
        // leaked into it.
        expect(response.headers.get("link")).toBeUndefined();

        const second = conn.request(getReq("/b"));
        await flush();
        transport.pushData(FINAL_CREATED);
        await flush();
        const next = await second;
        expect(next.statusCode).toBe(201);
        expect(dec(next.body)).toBe("new");
        expect(transport.written.length).toBe(2);
        await conn.close();
    }, 2000);

    it("(d) resolves a `100 Continue` + `200` exchange with the 200 (absent-hook control)", async () => {
        // This is also the control for test (g): NO hook is attached here and
        // the outcome is identical — skipping interims does not depend on the
        // hook being present.
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        await flush();

        transport.pushData(CONTINUE);
        await flush();
        transport.pushData(FINAL_OK);
        await flush();

        const response = await pending;
        expect(response.statusCode).toBe(200);
        expect(dec(response.body)).toBe("ok");
        expect(transport.written.length).toBe(1);
        expect(conn.state).toEqual({ state: "idle" });
        await conn.close();
    }, 2000);

    it("(e) rejects `101 Switching Protocols` with a typed error naming the status", async () => {
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        const rejection = rejectionOf(pending);
        await flush();

        transport.pushData(rawResponse("HTTP/1.1 101 Switching Protocols", { upgrade: "h2c" }));

        const error = await rejection;
        expect(error).toBeInstanceOf(SwitchingProtocolsError);
        const switching = error as SwitchingProtocolsError;
        expect(switching.kind).toBe("SwitchingProtocolsError");
        expect(switching.statusCode).toBe(101);
        expect(error.message).toContain("101");
        // The 101 header block (and any upgraded-protocol bytes behind it) are
        // poison — the abandoned connection must never hand them to a request.
        await expectAbandoned(conn, transport, 1);
        await conn.close();
    }, 2000);

    it("(f) rejects the 11th consecutive interim response and abandons the connection", async () => {
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        const rejection = rejectionOf(pending);
        await flush();

        const burst = Array.from({ length: 11 }, () => dec(CONTINUE)).join("") + dec(FINAL_OK);
        transport.pushData(enc(burst));
        await flush();

        const error = await rejection;
        expect(error).toBeInstanceOf(TooManyInformationalResponsesError);
        const tooMany = error as TooManyInformationalResponsesError;
        expect(tooMany.kind).toBe("TooManyInformationalResponsesError");
        expect(tooMany.limit).toBe(10);
        expect(tooMany.received).toBe(11);
        expect(error.message).toContain("limit of 10");

        // The 11th interim response and the final response behind it are
        // poison: before the abandonment fix the NEXT request here silently
        // RESOLVED with this exchange's own `200 "ok"` — exactly the response
        // mix-up the interim-skip work exists to remove. Now the connection is
        // terminal and refuses everything without writing a byte.
        await expectAbandoned(conn, transport, 1);

        // The terminal state persists after the transport close settles and
        // carries the desynchronised reason with the triggering error.
        await flush();
        expect(conn.state).toEqual({
            state: "closed",
            reason: { kind: "desynchronised", error: tooMany },
        });
        const refusedAgain = await rejectionOf(conn.request(getReq("/again")));
        expect(refusedAgain.message).toContain("desynchronised");
        expect(transport.written.length).toBe(1);
    }, 2000);

    it("still resolves a 204 final response after an interim response", async () => {
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        await flush();

        transport.pushData(CONTINUE);
        await flush();
        transport.pushData(rawResponse("HTTP/1.1 204 No Content", { "content-length": "55" }));
        await flush();

        const response = await pending;
        expect(response.statusCode).toBe(204);
        expect(response.body.length).toBe(0);
        expect(conn.state).toEqual({ state: "idle" });
        await conn.close();
    }, 2000);

    it("abandons even when the transport refuses to close", async () => {
        // A hostile transport whose close() rejects must not resurrect the
        // poisoned connection: the abandonment is already terminal before the
        // close is even attempted.
        class RefusingCloseTransport extends HandTransport {
            public override async close(): Promise<void> {
                return Promise.reject(new Error("transport refuses"));
            }
        }
        const transport = new RefusingCloseTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        const rejection = rejectionOf(pending);
        await flush();

        transport.pushData(enc("HTTP/1.1 200 OK\r\ntransfer-encoding: gzip\r\n\r\njunk"));
        await flush();

        const error = await rejection;
        expect(error).toBeInstanceOf(UnsupportedTransferEncodingError);
        expect(conn.state).toEqual({
            state: "closed",
            reason: { kind: "desynchronised", error },
        });
        const laterError = await rejectionOf(conn.request(getReq("/after")));
        expect(laterError.message).toContain("desynchronised");
        expect(transport.written.length).toBe(1);
    }, 2000);

    it("(j) consumes an interim response split across several partial data chunks", async () => {
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        await flush();

        // The 103's header block is split mid-status-line, mid-header-line,
        // and at the terminator — no single chunk holds a parseable response.
        transport.pushData(enc("HTTP/1.1 103 E"));
        await flush();
        transport.pushData(enc("arly Hints\r\nlink: </a.css>\r"));
        await flush();
        transport.pushData(enc("\n\r\n"));
        await flush();
        transport.pushData(FINAL_OK);
        await flush();

        const response = await pending;
        expect(response.statusCode).toBe(200);
        expect(dec(response.body)).toBe("ok");
        await conn.close();
    }, 2000);
});

describe("onInformationalResponse hook", () => {
    it("(g) fires once per interim response with its status and headers, before the final response resolves", async () => {
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });

        let finalSettled = false;
        // `settledDuringHook` is captured at hook-invocation time — it is the
        // proof the hook runs while the request is still pending.
        const calls: Array<{ statusCode: number; link: string | undefined; settledDuringHook: boolean }> = [];
        const hooked: InformationalResponseHook = (statusCode, headers): void => {
            calls.push({ statusCode, link: headers.get("link"), settledDuringHook: finalSettled });
        };
        const pending = conn
            .request(getReq("/a", hooked))
            .then((response: HttpResponse): HttpResponse => {
                finalSettled = true;
                return response;
            });
        await flush();

        transport.pushData(EARLY_HINTS);
        await flush();
        transport.pushData(CONTINUE);
        await flush();
        transport.pushData(FINAL_OK);
        await flush();

        const response = await pending;
        // One call per interim response, in wire order.
        expect(calls.length).toBe(2);
        expect(calls[0]?.statusCode).toBe(103);
        expect(calls[0]?.link).toBe("</early.css>; rel=preload");
        expect(calls[1]?.statusCode).toBe(100);
        // The hooks ran while the request was still pending — before the
        // final response resolved — and the exchange still resolves normally.
        expect(calls[0]?.settledDuringHook).toBe(false);
        expect(calls[1]?.settledDuringHook).toBe(false);
        expect(finalSettled).toBe(true);
        expect(response.statusCode).toBe(200);
        await conn.close();
    }, 2000);

    it("(h) rejects with InformationalResponseHookError and the hook's error as cause", async () => {
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        const hookFailure = new Error("hook exploded");
        const pending = conn.request(
            getReq("/a", (): void => {
                throw hookFailure;
            }),
        );
        const rejection = rejectionOf(pending);
        await flush();

        transport.pushData(EARLY_HINTS);
        await flush();

        const error = await rejection;
        expect(error).toBeInstanceOf(InformationalResponseHookError);
        const hookError = error as InformationalResponseHookError;
        expect(hookError.kind).toBe("InformationalResponseHookError");
        expect(hookError.statusCode).toBe(103);
        expect(hookError.cause).toBe(hookFailure);
        expect(error.message).toContain("onInformationalResponse hook");
        // The interim response was drained exactly before the hook ran, but
        // the exchange's final response may still arrive — before the
        // abandonment fix it WAS delivered, to the next request.
        await expectAbandoned(conn, transport, 1);

        // The late final response lands on the abandoned connection: it must
        // never be delivered to any request.
        transport.pushData(FINAL_OK);
        await flush();
        const refusedAgain = await rejectionOf(conn.request(getReq("/again")));
        expect(refusedAgain.message).toContain("desynchronised");
        expect(transport.written.length).toBe(1);
        await conn.close();
    }, 2000);

    it("does not fire for the final response itself", async () => {
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        let fired = false;
        const pending = conn.request(
            getReq("/", (): void => {
                fired = true;
            }),
        );
        await flush();
        transport.pushData(FINAL_OK);
        await flush();

        const response = await pending;
        expect(fired).toBe(false);
        expect(response.statusCode).toBe(200);
        await conn.close();
    }, 2000);
});

describe("transport death between interim and final responses", () => {
    it("(i) reports bytesReceived 0 when the close lands after a fully-drained interim", async () => {
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        const rejection = rejectionOf(pending);
        await flush();

        transport.pushData(EARLY_HINTS);
        await flush();
        transport.closeRemote();

        const error = await rejection;
        expect(error).toBeInstanceOf(ConnectionClosedError);
        const closed = error as ConnectionClosedError;
        expect(closed.kind).toBe("ConnectionClosedError");
        // bytesReceived measures the FINAL response only: the interim's bytes
        // were consumed and discarded, so 0 still means "the final response
        // never started" — the retry signal stays keyed to the final response.
        expect(closed.bytesReceived).toBe(0);
        expect(error.message).toContain("0 bytes received");
        await conn.close();
    }, 2000);

    it("counts only the final response's partial bytes when it had started arriving", async () => {
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        const rejection = rejectionOf(pending);
        await flush();

        transport.pushData(CONTINUE);
        await flush();
        const partial = enc("HTTP/1.1 200 OK\r\ncon");
        transport.pushData(partial);
        await flush();
        transport.closeRemote();

        const error = await rejection;
        expect(error).toBeInstanceOf(ConnectionClosedError);
        // The interim's bytes are NOT part of the count — only the partial
        // prefix of the final response's header block is.
        expect((error as ConnectionClosedError).bytesReceived).toBe(partial.length);
        await conn.close();
    }, 2000);
});

describe("interim responses before a HEAD final response", () => {
    it("(k) resolves a HEAD request with its bodyless 200 after a 103", async () => {
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(headReq());
        await flush();

        transport.pushData(EARLY_HINTS);
        await flush();
        // The 200 lies about content-length — for a HEAD response that value
        // describes an equivalent GET, never this message.
        transport.pushData(rawResponse("HTTP/1.1 200 OK", { "content-length": "123" }));
        await flush();

        const response = await pending;
        expect(response.statusCode).toBe(200);
        expect(response.body.length).toBe(0);
        expect(response.headers.get("content-length")).toBe("123");
        expect(conn.state).toEqual({ state: "idle" });
        // The transport was never closed — the bodyless final resolved on its
        // header terminator alone.
        expect(transport.state.state).toBe("open");
        await conn.close();
    }, 2000);

    it("never mistakes an unparseable HEAD status line for an interim response", async () => {
        // A HEAD response whose status line is garbage is bodyless by METHOD
        // with no extractable status — the framing decision carries status 0
        // ("unknown", RFC 9110 §15 has no such status), and 0 is neither an
        // interim status nor 101, so the skip loop treats it as a final
        // bodyless message and hands it to the parser, which rejects the
        // non-HTTP bytes as InvalidResponseError (the status-line regex and
        // extractStatusCode agree, so no input can slip past one but not the
        // other).
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(headReq());
        const rejection = rejectionOf(pending);
        await flush();

        transport.pushData(enc("GARBAGE\r\ncontent-length: 10\r\n\r\n"));

        const error = await rejection;
        expect(error).toBeInstanceOf(InvalidResponseError);
        expect(error.message).toContain("Invalid HTTP/1.1 response");
        await conn.close();
    }, 2000);
});
