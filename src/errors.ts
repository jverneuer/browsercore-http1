/**
 * Typed errors for @browsercore/http1.
 *
 * Errors are part of the API — every failure mode is an explicit type so callers
 * can match on `kind` instead of parsing messages.
 */

/** Discriminated union of all HTTP/1.1 error kinds. */
export type Http1ErrorKind =
    | "Http1Error"
    | "RedirectLimitError"
    | "InvalidResponseError"
    | "ContentEncodingError"
    | "ChunkEncodingError"
    | "UnsupportedTransferEncodingError"
    | "ResponseTruncatedError"
    | "ConnectionClosedError"
    | "ConnectionClosingError"
    | "SwitchingProtocolsError"
    | "TooManyInformationalResponsesError"
    | "InformationalResponseHookError"
    | "DecodeError";

/** Base class for all HTTP/1.1 errors. */
export class Http1Error extends Error {
    public readonly kind: Http1ErrorKind = "Http1Error";
    public override readonly cause: Error | undefined;

    constructor(message: string, options?: { cause?: Error }) {
        super(message, options);
        this.name = new.target.name;
        this.cause = options?.cause;
    }
}

/** Redirect chain exceeded {@link Http1Options.maxRedirects}. */
export class RedirectLimitError extends Http1Error {
    public override readonly kind = "RedirectLimitError" as const;
    public readonly limit: number;
    /** The URLs visited so far, in order — useful for debugging redirect loops. */
    public readonly trail: readonly string[];
    public override readonly cause: Error | undefined;

    constructor(limit: number, trail: readonly string[], options?: { cause?: Error }) {
        super(`Redirect limit of ${limit} exceeded after: ${trail.join(" → ")}`);
        this.name = "RedirectLimitError";
        this.limit = limit;
        this.trail = trail;
        this.cause = options?.cause;
    }
}

/** The remote sent bytes that could not be parsed as a valid HTTP/1.1 response. */
export class InvalidResponseError extends Http1Error {
    public override readonly kind = "InvalidResponseError" as const;
    /** The raw bytes that failed to parse — truncated to a sane length for logging. */
    public readonly rawPreview: string;
    public override readonly cause: Error | undefined;

    constructor(rawPreview: string, options?: { cause?: Error }) {
        super(`Invalid HTTP/1.1 response: ${rawPreview}`);
        this.name = "InvalidResponseError";
        this.rawPreview = rawPreview;
        this.cause = options?.cause;
    }
}

/** The response used a `content-encoding` this client cannot decode. */
export class ContentEncodingError extends Http1Error {
    public override readonly kind = "ContentEncodingError" as const;
    /** The unsupported (or corrupt) content-encoding token. */
    public readonly encoding: string;
    public override readonly cause: Error | undefined;

    constructor(encoding: string, options?: { cause?: Error }) {
        super(`Unsupported or corrupt content-encoding: ${encoding}`);
        this.name = "ContentEncodingError";
        this.encoding = encoding;
        this.cause = options?.cause;
    }
}

/** A chunked transfer-encoding body was malformed. */
export class ChunkEncodingError extends Http1Error {
    public override readonly kind = "ChunkEncodingError" as const;
    /** Byte offset in the body stream where the malformed chunk was detected. */
    public readonly offset: number;
    public override readonly cause: Error | undefined;

    constructor(offset: number, options?: { cause?: Error }) {
        super(`Malformed chunked encoding at offset ${offset}`);
        this.name = "ChunkEncodingError";
        this.offset = offset;
        this.cause = options?.cause;
    }
}

/**
 * The response carries a `transfer-encoding` whose final coding is not
 * `chunked` — the only transfer coding an HTTP/1.1 recipient is required to
 * decode (RFC 9112 §6.1).
 *
 * The framing classifier (connection.ts) and the response parser
 * (`parseResponse`) consult the SAME shared decision
 * (`classifyTransferEncoding`), so both stages reject together before any
 * body byte is consumed. The alternative — silently re-framing the message as
 * content-length or close-delimited — is exactly the mis-framing that makes a
 * keep-alive connection read the next response's bytes into this body. The
 * connection is left holding the un-parseable response at a frame boundary;
 * it is NOT safe for reuse (the exchange's outcome was discarded) — close it.
 */
export class UnsupportedTransferEncodingError extends Http1Error {
    public override readonly kind = "UnsupportedTransferEncodingError" as const;
    /** The offending `transfer-encoding` field value, verbatim. */
    public readonly coding: string;
    public override readonly cause: Error | undefined;

    constructor(coding: string, options?: { cause?: Error }) {
        super(`unsupported transfer-encoding: ${coding} — only a final chunked coding can be decoded (RFC 9112 §6.1)`, options);
        this.name = "UnsupportedTransferEncodingError";
        this.coding = coding;
        this.cause = options?.cause;
    }
}

/**
 * How the body of a truncated response was framed — the two wire shapes a
 * short read can take, discriminated on `framing` so callers can switch
 * exhaustively instead of probing optional fields (a nullable
 * `expected?: number` / `received?: number` pair on the error itself would
 * make "chunked and short" unrepresentable).
 */
export type ResponseTruncation =
    | {
        readonly framing: "content-length";
        /** The `content-length` the header block promised. */
        readonly expected: number;
        /** Body bytes actually received before the transport closed. */
        readonly received: number;
    }
    | { readonly framing: "chunked" };

/**
 * The transport closed after the response STARTED, leaving the framed body
 * incomplete: fewer body bytes than `content-length` promised, or a chunked
 * body whose terminating zero-size chunk never arrived.
 *
 * This is a distinct failure from {@link ConnectionClosedError} on purpose:
 * @browsercore/fetch may transparently retry a request that died before any
 * response headers arrived (a reused keep-alive connection race), but a
 * response that already started must surface — the request was acted on, and
 * a silently truncated body is corruption the caller cannot detect. Such a
 * read therefore never resolves.
 */
export class ResponseTruncatedError extends Http1Error {
    public override readonly kind = "ResponseTruncatedError" as const;
    /** Status line of the response that came up short. */
    public readonly statusCode: number;
    /** The framing shape the short body took — switch on `truncation.framing`. */
    public readonly truncation: ResponseTruncation;
    public override readonly cause: Error | undefined;

    constructor(statusCode: number, truncation: ResponseTruncation, options?: { cause?: Error }) {
        super(describeTruncation(statusCode, truncation), options);
        this.name = "ResponseTruncatedError";
        this.statusCode = statusCode;
        this.truncation = truncation;
        this.cause = options?.cause;
    }
}

/**
 * Build the {@link ResponseTruncatedError} message from its structured fields.
 *
 * The `never` guard in the default arm is the assertNever pattern inlined:
 * `assertNever` lives in utils.js, which imports this module, so importing it
 * here would create a module cycle (errors → utils → errors) that the lint
 * config's `import/no-cycle` forbids. Exhaustiveness is preserved — adding a
 * `ResponseTruncation` member without a case fails to compile because
 * `unhandled` is no longer `never`.
 */
function describeTruncation(statusCode: number, truncation: ResponseTruncation): string {
    switch (truncation.framing) {
        case "content-length":
            return `response truncated: transport closed after ${truncation.received} of ${truncation.expected} body bytes (status ${statusCode})`;
        case "chunked":
            return `chunked response truncated: transport closed before the terminating zero-size chunk (status ${statusCode})`;
        default: {
            const unhandled: never = truncation;
            throw new Error(`Unhandled response truncation framing: ${JSON.stringify(unhandled)}`);
        }
    }
}

/**
 * The transport closed before a complete response was received.
 *
 * `bytesReceived` distinguishes the reuse race a caller can safely retry
 * (0 bytes — the request may never have been processed) from a mid-response
 * death (partial bytes — the server was acting on the request). Chromium's
 * transparent-retry rule keys on exactly this signal
 * (HttpNetworkTransaction::ShouldResendRequest: resend only when the response
 * had not started), which is why the count is part of the typed contract
 * rather than something callers parse out of the message.
 */
export class ConnectionClosedError extends Http1Error {
    public override readonly kind = "ConnectionClosedError" as const;
    /**
     * Bytes buffered when the close arrived: 0 when nothing had been received,
     * or the size of the partial prefix (incomplete header block or a short
     * framed body — the latter also carries a {@link ResponseTruncatedError}
     * with the framing detail).
     *
     * The count measures the FINAL response being read, not the whole exchange:
     * interim (1xx) responses received before it are drained and discarded the
     * moment their header block completes, so their bytes are never counted.
     * This keeps the retry signal honest — 0 still means "the final response
     * never started", even when interim traffic (e.g. `103 Early Hints`) had
     * already flowed — which is the property @browsercore/fetch keys its
     * transparent retry on.
     */
    public readonly bytesReceived: number;

    constructor(bytesReceived: number, options?: { cause?: Error }) {
        super(`transport closed before response received (${bytesReceived} bytes received)`, options);
        this.name = "ConnectionClosedError";
        this.bytesReceived = bytesReceived;
    }
}

/** A new request was attempted on a connection that is closing. */
export class ConnectionClosingError extends Http1Error {
    public override readonly kind = "ConnectionClosingError" as const;

    constructor(options?: { cause?: Error }) {
        super("connection is closing — no new requests allowed", options);
        this.name = "ConnectionClosingError";
    }
}

/**
 * The remote sent `101 Switching Protocols` (RFC 9110 §15.3.2) — a FINAL
 * response that hands the byte stream to a different protocol.
 *
 * This client cannot honor an upgrade: it would have to yield the connection
 * to another protocol implementation, and skipping the 101 as an interim
 * response would hang the request waiting for a second final response this
 * protocol can never receive. The 101 header block is left unconsumed in the
 * connection buffer (a frame boundary), and any upgraded-protocol bytes the
 * remote sends follow it — the connection is NOT safe for reuse; close it.
 */
export class SwitchingProtocolsError extends Http1Error {
    public override readonly kind = "SwitchingProtocolsError" as const;
    /** The interim-final status that cannot be handled — always 101. */
    public readonly statusCode: number;
    public override readonly cause: Error | undefined;

    constructor(statusCode: number, options?: { cause?: Error }) {
        super(
            `received status ${statusCode} Switching Protocols: this client cannot hand the connection to an upgraded protocol (RFC 9110 §15.3.2)`,
            options,
        );
        this.name = "SwitchingProtocolsError";
        this.statusCode = statusCode;
        this.cause = options?.cause;
    }
}

/**
 * More interim (1xx) responses arrived than the fixed limit allows (10; RFC
 * 9110 §15.3 expects a handful — 100/103) before the final response; a server
 * streaming unbounded 1xx responses would otherwise keep a request pending
 * forever.
 *
 * The offending (limit+1)-th interim response is left UNCONSUMED in the
 * connection buffer, so the connection stays frame-synced but
 * response-desynchronized: the exchange's final response may still arrive and
 * would be delivered to whichever request reads next. The connection must be
 * closed, not reused.
 */
export class TooManyInformationalResponsesError extends Http1Error {
    public override readonly kind = "TooManyInformationalResponsesError" as const;
    /** The maximum number of interim responses consumed in one exchange. */
    public readonly limit: number;
    /** How many interim responses were seen when the read gave up (limit + 1). */
    public readonly received: number;
    public override readonly cause: Error | undefined;

    constructor(limit: number, received: number, options?: { cause?: Error }) {
        super(
            `received ${received} interim (1xx) responses before the final response — more than the limit of ${limit}`,
            options,
        );
        this.name = "TooManyInformationalResponsesError";
        this.limit = limit;
        this.received = received;
        this.cause = options?.cause;
    }
}

/**
 * The request's `onInformationalResponse` hook threw while being told about an
 * interim (1xx) response.
 *
 * Wrapper semantics, deliberately: the request rejects with this typed error
 * (matchable via `kind` like every failure in this package) and the hook's own
 * error is preserved as `cause` — the same pattern a failed
 * `transport.write()` takes (`ConnectionClosedError` with `cause`). The
 * interim response was already drained exactly, so the connection remains
 * frame-synced, but the exchange's final response may still arrive on it and
 * would be mis-delivered to a later request — close the connection instead of
 * reusing it.
 */
export class InformationalResponseHookError extends Http1Error {
    public override readonly kind = "InformationalResponseHookError" as const;
    /** The interim status the hook was reporting when it threw. */
    public readonly statusCode: number;
    public override readonly cause: Error | undefined;

    constructor(statusCode: number, options?: { cause?: Error }) {
        super(`onInformationalResponse hook threw while reporting interim response ${statusCode}`, options);
        this.name = "InformationalResponseHookError";
        this.statusCode = statusCode;
        this.cause = options?.cause;
    }
}

/** A slice of bytes could not be decoded as ASCII. */
export class DecodeError extends Http1Error {
    public override readonly kind = "DecodeError" as const;
    /** The index in the buffer that was out of bounds. */
    public readonly index: number;
    public override readonly cause: Error | undefined;

    constructor(index: number, options?: { cause?: Error }) {
        super(`decodeAscii: index out of bounds at position ${index}`);
        this.name = "DecodeError";
        this.index = index;
        this.cause = options?.cause;
    }
}
