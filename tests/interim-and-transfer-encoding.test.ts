import { describe, expect, it } from "vitest";
import { FakeTransportBase } from "./test-helpers.js";
import { connectHttp1 } from "../src/connection.js";
import {
    ConnectionClosedError,
    InformationalResponseHookError,
    InvalidResponseError,
    SwitchingProtocolsError,
    TooManyInformationalResponsesError,
    UnsupportedTransferEncodingError,
} from "../src/errors.js";
import { classifyTransferEncoding, parseResponse } from "../src/message.js";
import type { HttpResponse, InformationalResponseHook, HttpRequest } from "../src/types.js";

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

    public constructor() {
        super("hand");
    }

    public override async write(data: Uint8Array): Promise<void> {
        this.written.push(data);
    }

    /** Emit a `data` event synchronously, as a real socket would. */
    public pushData(chunk: Uint8Array): void {
        this.events.emit("data", chunk);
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

    it("(b) rejects a `transfer-encoding: gzip` response with the typed unsupported error", async () => {
        const transport = new HandTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        // The rejection handler attaches BEFORE the triggering push — the
        // typed rejection fires synchronously with the data event, and an
        // unattached handler would surface as an unhandled rejection noise.
        const rejection = rejectionOf(pending);
        await flush();

        transport.pushData(enc("HTTP/1.1 200 OK\r\ntransfer-encoding: gzip\r\n\r\n0123456789"));
        await flush();
        // With the fix the rejection already happened at framing time (before
        // any body byte was consumed); the close only guarantees the pre-fix
        // close-delimited fallback would RESOLVE, making this test fail
        // against the old behaviour instead of hanging on it.
        transport.closeRemote();

        const error = await rejection;
        expect(error).toBeInstanceOf(UnsupportedTransferEncodingError);
        const unsupported = error as UnsupportedTransferEncodingError;
        expect(unsupported.kind).toBe("UnsupportedTransferEncodingError");
        expect(unsupported.coding).toBe("gzip");
        expect(error.message).toContain("transfer-encoding");
        expect(error.message).toContain("gzip");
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
        await conn.close();
    }, 2000);

    it("(f) rejects the 11th consecutive interim response and leaves a frame boundary, not a torn message", async () => {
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

        // Documented post-error state: the first 10 interims were drained,
        // the 11th was left UNCONSUMED at a frame boundary (never half-read),
        // and the final response follows it in the buffer. The connection is
        // therefore response-desynchronized — a later request drains the
        // orphaned interim and is handed the PREVIOUS exchange's final
        // response, which is precisely why the connection must be closed
        // instead of reused. The assertion below proves the frame boundary
        // (a complete message, not torn bytes), not that reuse is legitimate.
        const later = conn.request(getReq("/later"));
        await flush();
        const orphaned = await later;
        expect(orphaned.statusCode).toBe(200);
        expect(dec(orphaned.body)).toBe("ok");
        await conn.close();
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
        // The interim response was drained exactly before the hook ran, so the
        // buffer is frame-synced — but the exchange's final response may still
        // arrive, so the connection is closed rather than reused.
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
