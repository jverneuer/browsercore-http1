/**
 * HTTP/1.1 connection implementation.
 *
 * Wires the message parser/serializer over a `@browsercore/transport` duplex byte
 * stream. Handles keep-alive via serial request/response on a single connection,
 * consumes and skips interim 1xx responses (RFC 9110 §15.3) so `request()`
 * resolves with the final response only, and classifies a mid-response transport
 * death against the response's framing decision (RFC 9112 §6.3) so callers get
 * typed errors (`ConnectionClosedError` / `ResponseTruncatedError`) — never a
 * silently truncated body.
 */

import {
    type CookieUrl,
    type Http1CloseReason,
    type Http1Connection,
    type Http1ConnectionId,
    type Http1ConnectionState,
    type Http1Options,
    type HttpMethod,
    type HttpRequest,
    type HttpResponse,
    type InformationalResponseHook,
    type ResponseFraming,
    systemClock,
} from "./types.js";
import {
    classifyContentLength,
    classifyTransferEncoding,
    joinedTransferEncoding,
    parseResponse,
    serializeRequest,
    parseChunkedEncoding,
} from "./message.js";
import { decompressBody } from "./decompress.js";
import { assertNever, createId, createDeferred, decodeAscii, nodeRandomSource } from "./utils.js";
import {
    ConnectionClosedError,
    ConnectionClosingError,
    ConflictingContentLengthError,
    ContentEncodingError,
    InformationalResponseHookError,
    ResponseTruncatedError,
    SwitchingProtocolsError,
    TooManyInformationalResponsesError,
    UnsupportedTransferEncodingError,
} from "./errors.js";
import {
    collectSetCookie,
    describeCloseReason,
    extractContentLengthValues,
    extractStatusCode,
    extractTransferEncoding,
    findChunkedBodyEnd,
    findHeaderEnd,
    isBodylessResponse,
    isInterimStatus,
    materialize,
    chunkIterable,
} from "./connection-helpers.js";

/**
 * Status code reported when a truncated response's status line never became
 * parseable. 0 is not a valid HTTP status (RFC 9110 §15), so it can never
 * collide with a real wire status — it unambiguously means "unknown". It is
 * also never an interim/101 status, so a garbage status line on a HEAD
 * response cannot be mistaken for an interim response by the skip loop.
 */
const UNKNOWN_STATUS_CODE = 0;

/** Wire status of `101 Switching Protocols` (RFC 9110 §15.3.2). */
const SWITCHING_PROTOCOLS_STATUS = 101;

/**
 * Maximum number of interim (1xx) responses consumed in one exchange before
 * giving up. RFC 9110 §15.3 expects a handful (100 Continue, 103 Early
 * Hints); a server streaming unbounded 1xx responses would otherwise keep a
 * request pending forever. Exceeding the bound rejects with
 * {@link TooManyInformationalResponsesError}, leaving the (limit+1)-th
 * interim response unconsumed at a frame boundary — the connection is
 * response-desynchronized and must be closed (see the error's doc).
 */
const MAX_INFORMATIONAL_RESPONSES = 10;

/**
 * The framings that can still be mid-read when the transport closes.
 *
 * `bodyless` resolves before any read is awaited and `close-delimited` drains
 * in its own wait, so neither can reach the close-failure path — narrowing the
 * union here (instead of accepting the full `ResponseFraming`) keeps
 * `responseClosedError` free of dead defensive branches: TypeScript proves at
 * the call site that only these three kinds can be thrown from.
 */
type InterruptedFraming = Extract<
    ResponseFraming,
    { readonly kind: "headers-incomplete" | "content-length" | "chunked" }
>;

/** Normalize an unknown promise-rejection reason into an `Error` for `cause` chains. */
function asError(value: unknown): Error {
    return value instanceof Error ? value : new Error(String(value));
}

/**
 * Classify how the response in `buf` is framed — the explicit, pure framing
 * decision `readResponse` loops on.
 *
 * One function, one decision: every framing fact (header completeness, the
 * body-delimiting mechanism, the body's byte span) is derived here, once, from
 * (method, buffered bytes). The connection's parse helpers consume the byte
 * span this function computes instead of re-deriving framing, so classifier
 * and parser cannot disagree about where a message ends. That agreement is
 * literal: both stages call `classifyTransferEncoding` and
 * `classifyContentLength` (message.ts) over the SAME joined multi-value
 * extractions (every header line, comma-joined — never first-wins or
 * last-wins), and RFC 9112 §6.3 rules 3-4 make Transfer-Encoding override
 * Content-Length and conflicting Content-Length values a MUST-reject.
 *
 * @throws {UnsupportedTransferEncodingError} when a `transfer-encoding` is
 *     present whose final coding this client cannot decode — the body's end
 *     cannot be determined safely, so the message is rejected before any body
 *     byte is consumed (the parser throws the same way for the same input).
 * @throws {ConflictingContentLengthError} when `content-length` lines disagree
 *     on the byte count (the parser throws the same way for the same input).
 */
function classifyResponseFraming(method: HttpMethod, buf: Uint8Array): ResponseFraming {
    const headerEnd = findHeaderEnd(buf);
    if (headerEnd === -1) {
        return { kind: "headers-incomplete" };
    }
    const bodyStart = headerEnd + 4;
    const headerText = decodeAscii(buf, 0, headerEnd);
    const statusCode = extractStatusCode(headerText);

    // A response to HEAD, and any 1xx/204/304, is body-less REGARDLESS of its
    // header fields — they may describe an equivalent GET, not this message.
    // The status rides on the decision (0 when unparseable — only possible
    // for HEAD, and never an interim/101 status) so the interim-skip loop in
    // `readResponse` reuses this extraction instead of drifting from it.
    if (isBodylessResponse(method, statusCode)) {
        return { kind: "bodyless", bodyStart, statusCode: statusCode ?? UNKNOWN_STATUS_CODE };
    }

    // Transfer-Encoding BEFORE Content-Length (RFC 9112 §6.3 rule 3). The
    // previous order here gave content-length precedence while `parseResponse`
    // decoded chunked — a response carrying both headers was framed one way
    // and decoded the other, corrupting keep-alive framing in both directions
    // (over- and under-consumption).
    const transferFraming = classifyTransferEncoding(extractTransferEncoding(headerText));
    switch (transferFraming.kind) {
        case "chunked":
            return { kind: "chunked", bodyStart };
        case "unsupported":
            throw new UnsupportedTransferEncodingError(transferFraming.coding);
        case "absent":
            break; // no transfer-encoding — content-length or close-delimiting
        default:
            return assertNever(transferFraming);
    }

    const clFraming = classifyContentLength(extractContentLengthValues(headerText));
    switch (clFraming.kind) {
        case "length":
            return { kind: "content-length", bodyStart, totalLength: bodyStart + clFraming.length };
        case "conflicting":
            // Duplicate content-length lines that disagree (RFC 9112 §6.3
            // rule 4) — the parser consults the SAME decision over the SAME
            // joined values, so both stages reject together instead of one
            // stage slicing the body short and buffering the remainder.
            throw new ConflictingContentLengthError(clFraming.values);
        case "absent":
            break; // no framing headers — the close delimits the body
        default:
            return assertNever(clFraming);
    }
    return { kind: "close-delimited", bodyStart };
}

/**
 * Read the status code out of a buffer whose header block is known complete —
 * `bodyStart` is one past the `\r\n\r\n` terminator, so the header text ends
 * exactly there and no second terminator scan is needed. A garbage status line
 * yields {@link UNKNOWN_STATUS_CODE}.
 */
function truncatedStatusCode(buf: Uint8Array, bodyStart: number): number {
    const headerText = decodeAscii(buf, 0, bodyStart - 4);
    return extractStatusCode(headerText) ?? UNKNOWN_STATUS_CODE;
}

/**
 * Build the typed failure for a transport close that interrupted a response.
 *
 * Pure: (framing decision, final buffer) → error. Together with
 * {@link classifyResponseFraming} this is the whole "what did the close mean"
 * decision:
 *
 * - headers never completed (including zero bytes) → ConnectionClosedError
 *   carrying the partial byte count — the reuse-race signal
 *   @browsercore/fetch keys its transparent retry on;
 * - headers complete but the framed body came up short → ResponseTruncatedError:
 *   a response that started must surface, and a short body must never resolve.
 */
function responseClosedError(framing: InterruptedFraming, buf: Uint8Array): ConnectionClosedError | ResponseTruncatedError {
    switch (framing.kind) {
        case "headers-incomplete":
            return new ConnectionClosedError(buf.length);
        case "content-length":
            return new ResponseTruncatedError(truncatedStatusCode(buf, framing.bodyStart), {
                framing: "content-length",
                expected: framing.totalLength - framing.bodyStart,
                received: buf.length - framing.bodyStart,
            });
        case "chunked":
            return new ResponseTruncatedError(truncatedStatusCode(buf, framing.bodyStart), {
                framing: "chunked",
            });
        default:
            return assertNever(framing);
    }
}

/**
 * The outcomes that leave the byte stream at an unknown message boundary.
 * After any of them the poisoned exchange's remaining bytes — an unconsumed
 * 101, an un-frameable header block, an unconsumed interim response, or the
 * final response still to come — would be handed to whichever request reads
 * next: exactly the response mix-up the interim-skip work exists to remove.
 * The connection therefore abandons itself (see
 * {@link Http1ConnectionImpl.abandon}) instead of returning to `idle`.
 */
function isDesynchronisingError(cause: unknown): boolean {
    return (
        cause instanceof UnsupportedTransferEncodingError ||
        cause instanceof ConflictingContentLengthError ||
        cause instanceof SwitchingProtocolsError ||
        cause instanceof TooManyInformationalResponsesError ||
        cause instanceof InformationalResponseHookError
    );
}

/** Concrete HTTP/1.1 connection. */
export class Http1ConnectionImpl implements Http1Connection {
    public readonly id: Http1ConnectionId;
    public state: Http1ConnectionState = { state: "idle" };

    /**
     * Incoming bytes not yet consumed by a parsed response. Drained by
     * `bytesConsumed` after every parse — this is what makes keep-alive work.
     */
    private buffer: Uint8Array = new Uint8Array(0);

    /** Resolvers awaiting the next `data` event from the transport. */
    private dataWaiters: Array<(data: Uint8Array) => void> = [];

    /** Resolvers awaiting connection close (used by `close()` to drain in-flight). */
    private closeWaiters: Array<() => void> = [];

    /**
     * Set once the transport can deliver no more bytes — via its "close" event,
     * or after a rejected write (a failed write means the connection is dead
     * even when no close event follows). Read by `readChunk` to fail fast
     * instead of waiting on events that can never arrive.
     */
    private transportClosed = false;

    /**
     * Number of requests currently in flight. Held as a field rather than
     * derived from `state` because `close()` transitions the discriminant to
     * `"closing"` while requests are still pending — deriving the count from
     * the discriminant would read 0 in that state and the final request's
     * finally block would never wake the draining close waiter.
     */
    private pending = 0;

    public constructor(
        id: Http1ConnectionId,
        private readonly options: Http1Options,
    ) {
        this.id = id;
        // The transport's EventProvider surface is string-event typed
        // (`(...args: unknown[]) => void`); the "data" event always carries a
        // single Uint8Array payload, narrowed here at the boundary.
        this.options.transport.on("data", (...args: unknown[]): void => {
            const chunk = args[0] as Uint8Array;
            this.appendBuffer(chunk);
            const waiter = this.dataWaiters.shift();
            if (waiter !== undefined) {
                waiter(chunk);
            }
        });
        this.options.transport.on("close", (): void => {
            this.markTransportClosed();
        });
    }

    public async request(req: HttpRequest): Promise<HttpResponse> {
        this.ensureOpen();

        this.pending += 1;
        this.transition({ state: "in_flight", pending: this.pending });

        try {
            // Cookie seam (optional): inject request cookies before serializing.
            const interceptor = this.options.cookieInterceptor;
            let wireReq = req;
            if (interceptor?.addCookies !== undefined) {
                wireReq = this.injectCookies(req, interceptor.addCookies(this.cookieUrl(req)));
            }
            const wire = serializeRequest(wireReq);
            try {
                await this.options.transport.write(wire);
            } catch (cause: unknown) {
                // A write failure on an established connection means the
                // connection is dead (reset socket, pool-close race). Surface
                // the raw transport rejection as the typed close error — cause
                // preserved for diagnostics — instead of letting a socket-level
                // error escape as an untyped value. Marking the transport
                // closed keeps every further request on this instance on the
                // fast-fail path even when the transport never emits its own
                // close event.
                this.markTransportClosed();
                throw new ConnectionClosedError(0, { cause: asError(cause) });
            }
            // The request method is part of the response's framing decision
            // (RFC 9110 §9.3.3): a response to HEAD has no body regardless of
            // its header fields. The optional hook rides on the request so
            // interim (1xx) responses can be observed before the final one.
            const response = await this.readResponse(req.method, req.onInformationalResponse);
            // Cookie seam (optional): collect response Set-Cookie headers.
            if (interceptor?.storeCookies !== undefined) {
                interceptor.storeCookies(this.cookieUrl(wireReq), collectSetCookie(response.headers));
            }
            return response;
        } catch (cause: unknown) {
            // A desynchronising outcome must not merely reject: the `finally`
            // below would hand the connection back to callers in `idle` with
            // the poisoned exchange still on the wire, and the NEXT request()
            // would read it — the exact response mix-up this package exists to
            // prevent. Abandon instead: the connection goes terminal and the
            // poisoned bytes are never readable again.
            if (isDesynchronisingError(cause)) {
                this.abandon(asError(cause));
            }
            throw cause;
        } finally {
            this.pending -= 1;
            if (this.pending === 0) {
                // Wake a draining close() regardless of the current state — it
                // may have pushed a waiter while this request was in flight.
                if (this.closeWaiters.length > 0) {
                    for (const waiter of this.closeWaiters) {
                        waiter();
                    }
                    this.closeWaiters = [];
                }
                // An abandoned connection is TERMINAL (`closed` with a
                // `desynchronised` reason): resetting it to `idle` here would
                // resurrect it and let a later request() read the poisoned
                // bytes. A `closing` set by a draining close() is NOT
                // terminal — resetting to idle is exactly the protocol
                // close() relies on to proceed with its teardown.
                if (this.state.state !== "closed") {
                    this.transition({ state: "idle" });
                }
            } else if (this.state.state !== "closed") {
                this.transition({ state: "in_flight", pending: this.pending });
            }
        }
    }

    /**
     * Abandon the connection after a desynchronising outcome.
     *
     * The poisoned exchange's remaining bytes can never be reconciled with
     * the request stream, so the connection goes TERMINAL immediately:
     * `closed` with the `desynchronised` reason (carrying the triggering
     * error for diagnostics) — every later `request()` rejects via
     * `ensureOpen` with the typed `ConnectionClosedError` (`bytesReceived: 0`,
     * message naming the `desynchronised` reason) and nothing is written —
     * and the transport is closed underneath so no further bytes for the dead
     * exchange are even accepted. The poisoned bytes stay in the buffer,
     * unreachable by any read.
     *
     * Terminal-by-`closed` (not `closing`) on purpose: `closing` is the
     * DRAINING state a cooperative `close()` sets and its protocol relies on
     * the in-flight request's `finally` resetting to `idle` to proceed with
     * the teardown — an abandoned connection must never re-enter that flow.
     */
    private abandon(cause: Error): void {
        this.transition({ state: "closed", reason: { kind: "desynchronised", error: cause } });
        this.markTransportClosed();
        void this.options.transport.close().catch((): void => {
            // A transport that refuses to close cleanly cannot resurrect the
            // connection — the state is already terminal.
        });
    }

    public async close(reason?: Http1CloseReason): Promise<void> {
        const effectiveReason: Http1CloseReason = reason ?? { kind: "client_close" };
        if (this.isClosedOrClosing()) {
            return;
        }

        // If requests are in flight, wait for them to drain before closing.
        if (this.pending > 0) {
            this.transition({ state: "closing" });
            const deferred = createDeferred<void>();
            this.closeWaiters.push(deferred.resolve);
            await deferred.promise;
        }

        if (this.isClosedOrClosing()) {
            return;
        }
        this.transition({ state: "closed", reason: effectiveReason });
        await this.options.transport.close();
    }

    private isClosedOrClosing(): boolean {
        const s = this.state.state;
        return s === "closed" || s === "closing";
    }

    /**
     * Read bytes from the transport until a complete FINAL response is
     * available.
     *
     * Each pass classifies the buffer (`classifyResponseFraming`) and either
     * resolves, skips an interim response, or waits for more bytes. Interim
     * (1xx) responses (RFC 9110 §15.3) are drained exactly — a 1xx is
     * terminated by its header block (RFC 9112 §6.3 item 1) — reported to the
     * optional hook, and read past: resolving here would hand the caller a
     * `103 Early Hints`/`100 Continue` as if it were the final response and
     * leave the real response buffered for the NEXT request (a response
     * mix-up). `101 Switching Protocols` is a final response this client
     * cannot honor, so it rejects with `SwitchingProtocolsError`.
     *
     * When the transport closes first, the framing in hand decides the
     * failure (`responseClosedError`): a response whose headers never
     * completed is a ConnectionClosedError; one whose framed body came up
     * short is a ResponseTruncatedError. The connection NEVER resolves a
     * truncated body — a successful-looking response with a partially-filled
     * Content-Length body is exactly the corruption a caller cannot detect.
     * Only a genuinely close-delimited response (RFC 9112 §6.3 item 3)
     * resolves on the close.
     */
    private async readResponse(
        method: HttpMethod,
        onInformationalResponse: InformationalResponseHook | undefined,
    ): Promise<HttpResponse> {
        // Interim count for the bound check; incremented only after an interim
        // response has been drained, so the count always equals interims
        // actually consumed.
        let informationalSeen = 0;
        while (true) {
            const framing = classifyResponseFraming(method, this.buffer);
            switch (framing.kind) {
                case "headers-incomplete":
                    break; // more bytes needed
                case "bodyless": {
                    if (isInterimStatus(framing.statusCode)) {
                        // Bound before draining: the offending interim response
                        // stays unconsumed at a frame boundary; the hook does
                        // not fire for a response being rejected wholesale.
                        if (informationalSeen >= MAX_INFORMATIONAL_RESPONSES) {
                            throw new TooManyInformationalResponsesError(
                                MAX_INFORMATIONAL_RESPONSES,
                                informationalSeen + 1,
                            );
                        }
                        const interim = this.parseHeadersOnly(framing.bodyStart);
                        informationalSeen += 1;
                        // The hook fires AFTER the exact drain (a throwing
                        // hook must not strand interim bytes mid-message in
                        // the buffer) and BEFORE the next read (Early Hints
                        // headers are useful while the real response is still
                        // in flight). Synchronous by contract — no await.
                        if (onInformationalResponse !== undefined) {
                            this.notifyInformationalResponse(onInformationalResponse, interim);
                        }
                        continue;
                    }
                    if (framing.statusCode === SWITCHING_PROTOCOLS_STATUS) {
                        throw new SwitchingProtocolsError(framing.statusCode);
                    }
                    return this.parseHeadersOnly(framing.bodyStart);
                }
                case "content-length":
                    if (this.buffer.length >= framing.totalLength) {
                        return this.parseAndDrain(framing.totalLength);
                    }
                    break; // body still short — more bytes needed
                case "chunked": {
                    const bodyEnd = findChunkedBodyEnd(this.buffer, framing.bodyStart);
                    if (bodyEnd !== -1) {
                        return this.parseAndDrain(bodyEnd);
                    }
                    break; // terminating zero-size chunk not arrived yet
                }
                case "close-delimited":
                    return this.readCloseDelimited();
                default:
                    return assertNever(framing);
            }
            // Sequential streaming reads from the transport; order is load-bearing.
            // eslint-disable-next-line no-await-in-loop
            if ((await this.readChunk()) === undefined) {
                // Transport closed before this framed response could complete.
                // TypeScript narrows `framing` to InterruptedFraming here: the
                // bodyless and close-delimited cases returned above.
                throw responseClosedError(framing, this.buffer);
            }
        }
    }

    /**
     * Drain a close-delimited body: no content-length, not chunked, and not a
     * body-less-framed response — the body runs until the transport closes
     * (RFC 9112 §6.3 item 3), so its boundary cannot be known from headers
     * alone. Only the close can complete such a response; every read is
     * awaited and the buffered bytes become the body when it arrives.
     */
    private async readCloseDelimited(): Promise<HttpResponse> {
        while (true) {
            // Sequential streaming reads; the close event settles the final wait.
            // eslint-disable-next-line no-await-in-loop
            if ((await this.readChunk()) === undefined) {
                const { response } = parseResponse(this.buffer);
                this.buffer = this.buffer.slice(0, 0);
                return this.decodeBody(response);
            }
        }
    }

    /**
     * Invoke the request's `onInformationalResponse` hook for one drained
     * interim response.
     *
     * A throwing hook must reject the REQUEST — with the typed wrapper
     * (`InformationalResponseHookError`, the hook's error as `cause`, the same
     * pattern as a failed `transport.write()`) — never escape as a foreign
     * exception from inside the read loop. Factored out of `readResponse`'s
     * interim arm both to keep the loop under the lint depth limit and so the
     * wrapper contract lives in one named place.
     */
    private notifyInformationalResponse(
        onInformationalResponse: InformationalResponseHook,
        interim: HttpResponse,
    ): void {
        try {
            onInformationalResponse(interim.statusCode, interim.headers);
        } catch (cause: unknown) {
            throw new InformationalResponseHookError(interim.statusCode, {
                cause: asError(cause),
            });
        }
    }

    /**
     * Parse a body-less response (headers only) and drain exactly the header
     * block from the buffer, keeping the connection in sync for the next
     * request. Transfer-encoding / content-encoding decoding is skipped
     * deliberately: the message has no body, so a `transfer-encoding: chunked`
     * or `content-encoding` header here describes an equivalent GET's body —
     * running the decoders on the empty body would either corrupt it or throw.
     * `headerTerminated` tells `parseResponse` the message IS its header
     * block, so a hostile `transfer-encoding: gzip` here must not derail the
     * drain with an unsupported-encoding rejection over headers that frame
     * nothing.
     */
    private parseHeadersOnly(bodyStart: number): HttpResponse {
        const { response, bytesConsumed } = parseResponse(this.buffer.slice(0, bodyStart), {
            headerTerminated: true,
        });
        this.buffer = this.buffer.slice(bytesConsumed);
        return { ...response, body: new Uint8Array(0) };
    }

    /**
     * Parse the first `totalLength` bytes, drain them from the buffer, then
     * decode transfer-encoding (chunked) and content-encoding in the correct
     * order: transfer-encoding first (it's the outer framing), then
     * content-encoding on the reassembled bytes.
     */
    private parseAndDrain(totalLength: number): Promise<HttpResponse> {
        const { response, bytesConsumed } = parseResponse(this.buffer.slice(0, totalLength));
        this.buffer = this.buffer.slice(bytesConsumed);
        return this.decodeBody(response);
    }

    /**
     * Apply transfer-encoding (chunked) decoding then content-encoding
     * decompression to a parsed response's body. `parseResponse` is kept pure
     * (wire-format only); this is where protocol semantics get applied.
     */
    private async decodeBody(response: HttpResponse): Promise<HttpResponse> {
        let body = response.body;

        // The chunked question is asked through `classifyTransferEncoding`
        // over the SAME joined multi-value view the framing classifier used —
        // so the decoder is structurally unable to disagree with the framing
        // (that disagreement was the both-headers mis-framing bug), and a
        // `transfer-encoding` split across header lines cannot be read
        // differently here than it was at framing time. An unsupported
        // transfer-encoding never reaches this point:
        // `classifyResponseFraming` rejects it before any parse, so only the
        // chunked arm is needed here.
        if (classifyTransferEncoding(joinedTransferEncoding(response.headers)).kind === "chunked") {
            body = await materialize(parseChunkedEncoding(chunkIterable(body)));
        }

        const contentEncoding = response.headers.get("content-encoding");
        if (contentEncoding !== undefined) {
            const provider = this.options.decompressionProvider;
            if (provider === undefined) {
                // No backend was injected — we cannot safely decode. Raising
                // here keeps the "no corrupt bytes" invariant instead of
                // returning the compressed body as-is.
                throw new ContentEncodingError(contentEncoding);
            }
            body = decompressBody(body, contentEncoding, provider);
        }

        return { ...response, body };
    }

    /** Read one chunk from the transport, or `undefined` once it has closed. */
    private readChunk(): Promise<Uint8Array | undefined> {
        // A waiter registered after the close already fired would otherwise
        // sleep forever — no further events can arrive on a dead transport —
        // so resolve immediately: a request issued on a dead connection must
        // fail fast (typed close error), never hang.
        if (this.transportClosed) {
            // The `undefined` payload is the close signal itself — resolving
            // without it would change the promise's type to `void` and break
            // the readChunk contract.
            // oxlint-disable-next-line unicorn/no-useless-undefined
            return Promise.resolve(undefined);
        }
        return new Promise((resolve: (value: Uint8Array | undefined) => void) => {
            this.dataWaiters.push((chunk: Uint8Array) => {
                if (this.transportClosed && chunk.length === 0) {
                    // Resolver param is `(value: Uint8Array | undefined) => void`
                    // (non-optional), so `undefined` must be passed explicitly.
                    // oxlint-disable-next-line unicorn/no-useless-undefined
                    resolve(undefined);
                } else {
                    resolve(chunk);
                }
            });
        });
    }

    /**
     * Record that the transport can deliver no more bytes, and wake every
     * pending read so it observes the death instead of waiting on events that
     * will never come. Invoked from the transport's "close" event and after a
     * failed write — a write rejection means the connection is dead even if
     * the transport never emits its own close event, and leaving other
     * in-flight reads asleep there would hang them.
     */
    private markTransportClosed(): void {
        this.transportClosed = true;
        // Wake any pending reads so they can observe the closed transport.
        while (this.dataWaiters.length > 0) {
            const waiter = this.dataWaiters.shift();
            if (waiter !== undefined) {
                waiter(new Uint8Array(0));
            }
        }
    }

    private appendBuffer(chunk: Uint8Array): void {
        if (chunk.length === 0) {
            return;
        }
        const next = new Uint8Array(this.buffer.length + chunk.length);
        next.set(this.buffer, 0);
        next.set(chunk, this.buffer.length);
        this.buffer = next;
    }

    private ensureOpen(): void {
        const s = this.state;
        switch (s.state) {
            case "idle":
            case "in_flight":
                return;
            case "closing":
                throw new ConnectionClosingError();
            case "closed":
                // Typed per code-standards §16: a request refused on an
                // already-closed connection must be matchable, not a bare
                // Error. ConnectionClosedError with bytesReceived 0 is
                // semantically "this connection is closed; a new one is
                // needed" — exactly the signal @browsercore/fetch keys its
                // transparent retry on — and the detail embeds the close
                // reason (e.g. `desynchronised: …`) for diagnostics.
                throw new ConnectionClosedError(0, {
                    detail: `connection is closed: ${describeCloseReason(s.reason)}`,
                });
            default:
                assertNever(s);
        }
    }

    private transition(next: Http1ConnectionState): void {
        this.state = next;
    }

    /**
     * Build the cookie-matching URL for a request.
     *
     * http1 is scheme-agnostic — TLS lives below the transport, so the protocol
     * is not known here. We derive `host` from the `host` header and `path` from
     * the request target, and default `protocol` to `https:` as a best-effort
     * (this stack is built for TLS). The seam is optional and only invoked when
     * a caller supplies an interceptor.
     */
    private cookieUrl(req: HttpRequest): CookieUrl {
        const host = req.headers.get("host") ?? "";
        return {
            host: host.split(":")[0] ?? host,
            path: new URL(`http://${host}${req.url}`).pathname,
            protocol: "https:",
        };
    }

    /**
     * Merge cookies returned by the interceptor into a request. A bare string
     * is treated as the `Cookie` header value; a map is merged name->value.
     */
    private injectCookies(
        req: HttpRequest,
        cookies: Map<string, string> | string,
    ): HttpRequest {
        if (typeof cookies === "string") {
            if (cookies === "") {
                return req;
            }
            const headers = new Map([...req.headers, ["cookie", cookies]]);
            return { ...req, headers };
        }
        if (cookies.size === 0) {
            return req;
        }
        const headers = new Map(req.headers);
        for (const [name, value] of cookies) {
            headers.set(name, value);
        }
        return { ...req, headers };
    }
}

/**
 * Establish an HTTP/1.1 connection over an existing transport.
 *
 * The transport is assumed to be already connected — this function only wraps
 * it with the HTTP/1.1 protocol state machine.
 */
export function connectHttp1(options: Http1Options): Promise<Http1Connection> {
    const random = options.random ?? nodeRandomSource;
    const id = createId("http1", random, options.clock ?? systemClock);
    return Promise.resolve(new Http1ConnectionImpl(id, options));
}
