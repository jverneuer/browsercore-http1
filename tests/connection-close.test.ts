import { describe, expect, it } from "vitest";
import { FakeTransportBase } from "./test-helpers.js";
import { connectHttp1 } from "../src/connection.js";
import {
    ConnectionClosedError,
    InvalidResponseError,
    ResponseTruncatedError,
} from "../src/errors.js";
import type { ResponseTruncation } from "../src/errors.js";
import type { HttpRequest } from "../src/types.js";

/**
 * A transport the test drives by hand — push bytes and close events on its own
 * schedule. This is what lets a test kill the connection at an exact byte
 * offset (empty buffer, mid-header, mid-body, mid-chunk) and pin which typed
 * error the death must surface as.
 *
 * Composes an injected EventProvider (via FakeTransportBase) rather than
 * extending node:events — matches the production Transport pattern.
 */
class ControllableTransport extends FakeTransportBase {
    public readonly written: Uint8Array[] = [];

    public constructor() {
        super("ctrl");
    }

    public override async write(data: Uint8Array): Promise<void> {
        this.written.push(data);
    }

    public override async close(): Promise<void> {
        this.state = { state: "closed", reason: { kind: "client_close" } };
        this.events.emit("close", false);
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

/** A transport whose write always fails, the way a reset socket does. */
class DyingWriteTransport extends FakeTransportBase {
    public readonly failure: Error;

    public constructor(failure: Error) {
        super("dying");
        this.failure = failure;
    }

    public override async write(_data: Uint8Array): Promise<void> {
        return Promise.reject(this.failure);
    }
}

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);

/** Yield to the event loop so pending microtasks (promise continuations) drain. */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const getReq = (url = "/"): HttpRequest => ({
    method: "GET",
    url,
    headers: new Map([["host", "example.com"]]),
    body: { kind: "empty" as const },
});

/**
 * Capture the typed rejection of a pending request. Vitest's test timeout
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

describe("connection death before response headers (ConnectionClosedError)", () => {
    it("reports bytesReceived 0 when the transport closes before any bytes arrive", async () => {
        const transport = new ControllableTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        await flush();

        transport.closeRemote();

        const error = await rejectionOf(pending);
        expect(error).toBeInstanceOf(ConnectionClosedError);
        const closed = error as ConnectionClosedError;
        expect(closed.kind).toBe("ConnectionClosedError");
        expect(closed.bytesReceived).toBe(0);
        expect(error.message).toMatch(/transport closed before response received \(0 bytes received\)/);
        await conn.close();
    });

    it("reports the partial byte count when the header block is incomplete — never InvalidResponseError", async () => {
        const transport = new ControllableTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        await flush();

        // A header block cut off mid-field: parseable-looking bytes, but no
        // terminator. The old behavior fed this to the response parser and
        // surfaced a misleading "malformed response" error; a dead connection
        // must be a ConnectionClosedError carrying the partial size.
        const partial = enc("HTTP/1.1 200 OK\r\ncontent-ty");
        transport.pushData(partial);
        await flush();
        transport.closeRemote();

        const error = await rejectionOf(pending);
        expect(error).toBeInstanceOf(ConnectionClosedError);
        expect(error).not.toBeInstanceOf(InvalidResponseError);
        const closed = error as ConnectionClosedError;
        expect(closed.kind).toBe("ConnectionClosedError");
        expect(closed.bytesReceived).toBe(partial.length);
        expect(error.message).toContain(`${partial.length} bytes`);
        await conn.close();
    });

    it("fails a further request fast with the existing closed error instead of hanging on the dead transport", async () => {
        const transport = new ControllableTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        await flush();

        const partial = enc("HTTP/1.1 200 OK\r\ncontent-ty");
        transport.pushData(partial);
        await flush();
        transport.closeRemote();
        await rejectionOf(pending);

        // The transport can never deliver another byte. A second request on
        // the same instance must reject with the existing closed error — if
        // this regresses to a hang, the test times out and fails. The count
        // still reports the dead connection's leftover partial prefix, which
        // is the honest number of bytes that connection received.
        const again = conn.request(getReq("/next"));
        const error = await rejectionOf(again);
        expect(error).toBeInstanceOf(ConnectionClosedError);
        const closed = error as ConnectionClosedError;
        expect(closed.kind).toBe("ConnectionClosedError");
        expect(closed.bytesReceived).toBe(partial.length);
    });
});

describe("connection death mid-body (ResponseTruncatedError)", () => {
    it("rejects with expected/received byte counts when a content-length body comes up short", async () => {
        const transport = new ControllableTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        await flush();

        // Complete headers promising 100 body bytes; only 40 arrive, then the
        // connection dies. This must NEVER resolve as a successful response
        // with a truncated body.
        transport.pushData(enc(`HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n${"x".repeat(40)}`));
        await flush();
        transport.closeRemote();

        const error = await rejectionOf(pending);
        expect(error).toBeInstanceOf(ResponseTruncatedError);
        const truncated = error as ResponseTruncatedError;
        expect(truncated.kind).toBe("ResponseTruncatedError");
        expect(truncated.statusCode).toBe(200);
        expect(truncated.truncation).toEqual({
            framing: "content-length",
            expected: 100,
            received: 40,
        });
        expect(error.message).toContain("40 of 100 body bytes");
        await conn.close();
    });

    it("rejects as truncated when the close lands before any body byte of a content-length response", async () => {
        // Headers complete, body empty at close: the response STARTED, so this
        // is a truncation (statusCode known) — not a ConnectionClosedError.
        const transport = new ControllableTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        await flush();

        transport.pushData(enc("HTTP/1.1 200 OK\r\ncontent-length: 5\r\n\r\n"));
        await flush();
        transport.closeRemote();

        const error = await rejectionOf(pending);
        expect(error).toBeInstanceOf(ResponseTruncatedError);
        expect((error as ResponseTruncatedError).truncation).toEqual({
            framing: "content-length",
            expected: 5,
            received: 0,
        });
        await conn.close();
    });

    it("rejects with the chunked framing shape when the terminating zero-size chunk never arrives", async () => {
        const transport = new ControllableTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        await flush();

        // One complete chunk, but no "0\r\n\r\n" terminator: the chunked body
        // is incomplete, and the close must surface as truncation.
        transport.pushData(enc("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhello\r\n"));
        await flush();
        transport.closeRemote();

        const error = await rejectionOf(pending);
        expect(error).toBeInstanceOf(ResponseTruncatedError);
        const truncated = error as ResponseTruncatedError;
        expect(truncated.kind).toBe("ResponseTruncatedError");
        expect(truncated.truncation).toEqual({ framing: "chunked" });
        expect(truncated.statusCode).toBe(200);
        expect(error.message).toContain("zero-size chunk");
        await conn.close();
    });

    it("reports statusCode 0 when a truncated response's status line never became parseable", async () => {
        // 0 is not a valid HTTP status (RFC 9110 §15), so it can only mean
        // "the status line was garbage" — never a real wire status.
        const transport = new ControllableTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        await flush();

        transport.pushData(enc("GARBAGE\r\ncontent-length: 10\r\n\r\nabc"));
        await flush();
        transport.closeRemote();

        const error = await rejectionOf(pending);
        expect(error).toBeInstanceOf(ResponseTruncatedError);
        expect((error as ResponseTruncatedError).statusCode).toBe(0);
        await conn.close();
    });
});

describe("ResponseTruncatedError exhaustiveness guard", () => {
    it("throws when a truncation shape has no message case", () => {
        // The message builder's never-guard is the assertNever pattern (inlined
        // because utils.js imports errors.ts — a direct import would cycle).
        // Feed it a discriminant the union does not declare, exactly the way
        // the lifecycle tests force unhandled state discriminants, to prove
        // the guard fires instead of silently emitting the wrong message.
        const unhandled = { framing: "mystery" } as unknown as ResponseTruncation;
        expect(() => new ResponseTruncatedError(200, unhandled)).toThrowError(
            /Unhandled response truncation framing/,
        );
    });
});

describe("close-delimited responses still resolve (RFC 9112 §6.3 item 3)", () => {
    it("resolves with the full buffered body when the transport closes a close-delimited response", async () => {
        const transport = new ControllableTransport();
        const conn = await connectHttp1({ transport });
        const pending = conn.request(getReq());
        await flush();

        // No content-length and not chunked: the close IS the body's end
        // delimiter, so this death is a complete response — not an error.
        transport.pushData(enc("HTTP/1.1 200 OK\r\n\r\npart1-"));
        await flush();
        transport.pushData(enc("part2"));
        await flush();
        transport.closeRemote();

        const response = await pending;
        expect(response.statusCode).toBe(200);
        expect(dec(response.body)).toBe("part1-part2");
        await conn.close();
    });
});

describe("write failures surface as ConnectionClosedError", () => {
    it("wraps a rejecting transport.write with the original error as cause", async () => {
        const failure = new Error("socket hung up");
        const transport = new DyingWriteTransport(failure);
        const conn = await connectHttp1({ transport });

        const error = await rejectionOf(conn.request(getReq()));
        expect(error).toBeInstanceOf(ConnectionClosedError);
        const closed = error as ConnectionClosedError;
        expect(closed.kind).toBe("ConnectionClosedError");
        expect(closed.bytesReceived).toBe(0);
        expect(closed.cause).toBe(failure);
        expect(error.message).toMatch(/transport closed before response received/);
    });

    it("normalizes a non-Error rejection reason into an Error cause", async () => {
        // Transports are injected; their rejection reasons are unknown data.
        class NonErrorRejectionTransport extends DyingWriteTransport {
            public override async write(): Promise<void> {
                return Promise.reject("reset by peer");
            }
        }
        const conn = await connectHttp1({ transport: new NonErrorRejectionTransport(new Error("unused")) });

        const error = await rejectionOf(conn.request(getReq()));
        expect(error).toBeInstanceOf(ConnectionClosedError);
        const cause = (error as ConnectionClosedError).cause;
        expect(cause).toBeInstanceOf(Error);
        expect(cause?.message).toBe("reset by peer");
    });

    it("fails a further request fast after a write rejection instead of hanging", async () => {
        const transport = new DyingWriteTransport(new Error("socket hung up"));
        const conn = await connectHttp1({ transport });

        await rejectionOf(conn.request(getReq()));

        // The write failure proved the connection dead; a further request must
        // reject (never hang waiting for bytes that cannot arrive).
        const error = await rejectionOf(conn.request(getReq("/next")));
        expect(error).toBeInstanceOf(ConnectionClosedError);
        expect((error as ConnectionClosedError).kind).toBe("ConnectionClosedError");
    });
});

describe("keep-alive framing on one connection", () => {
    it("keeps the next response's leftover bytes buffered after a complete response", async () => {
        // Guard test: one data event carries a complete response PLUS the start
        // of the next one. The first parse must consume exactly its own message
        // length; the leftover stays buffered for the second request. A
        // framing decision that over-consumed (or resolved the first response
        // against the whole buffer) would corrupt every subsequent response.
        const transport = new ControllableTransport();
        const conn = await connectHttp1({ transport });
        const first = conn.request(getReq("/a"));
        await flush();

        transport.pushData(enc("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nokHTTP/1.1 201 Cre"));
        await flush();

        const response = await first;
        expect(response.statusCode).toBe(200);
        expect(dec(response.body)).toBe("ok");

        const second = conn.request(getReq("/b"));
        await flush();
        transport.pushData(enc("ated\r\ncontent-length: 3\r\n\r\nnew"));

        const next = await second;
        expect(next.statusCode).toBe(201);
        expect(dec(next.body)).toBe("new");
        // Both requests went over the SAME transport — keep-alive preserved.
        expect(transport.written.length).toBe(2);
        await conn.close();
    });

    it("keeps serving complete responses across consecutive requests", async () => {
        const transport = new ControllableTransport();
        const conn = await connectHttp1({ transport });
        const first = conn.request(getReq("/a"));
        await flush();
        transport.pushData(enc("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok"));
        await flush();
        expect(dec((await first).body)).toBe("ok");

        const second = conn.request(getReq("/b"));
        await flush();
        transport.pushData(enc("HTTP/1.1 200 OK\r\ncontent-length: 3\r\n\r\nbye"));
        await flush();
        expect(dec((await second).body)).toBe("bye");
        expect(transport.written.length).toBe(2);
        await conn.close();
    });
});
