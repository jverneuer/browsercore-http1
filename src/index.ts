/**
 * @browsercore/http1 — public API surface.
 *
 * HTTP/1.1 client over any duplex byte stream. No knowledge of TLS or TCP.
 * Higher layers (cookies, fetch, profiles) compose exclusively through these exports.
 */

export { connectHttp1, Http1ConnectionImpl } from "./connection.js";

export {
    ChunkEncodingError,
    ConflictingContentLengthError,
    ConnectionClosedError,
    ConnectionClosingError,
    ContentEncodingError,
    DecodeError,
    Http1Error,
    InformationalResponseHookError,
    InvalidResponseError,
    ResponseTruncatedError,
    RedirectLimitError,
    SwitchingProtocolsError,
    TooManyInformationalResponsesError,
    UnsupportedTransferEncodingError,
} from "./errors.js";

export { type ResponseTruncation } from "./errors.js";

export {
    classifyContentLength,
    classifyTransferEncoding,
    formatHeaderName,
    parseChunkedEncoding,
    parseResponse,
    serializeRequest,
    type ContentLengthFraming,
    type Headers,
    type ParseResponseOptions,
    type ParseResponseResult,
    type StartLine,
    type TransferEncodingFraming,
} from "./message.js";

export {
    decompressBody,
    isSupportedContentEncoding,
    type ContentEncoding,
    type DecompressionProvider,
} from "./decompress.js";

export {
    followRedirects,
    isRedirectStatus,
    resolveRedirectUrl,
    type FollowRedirectsOptions,
    type RedirectStatusCode,
} from "./redirect.js";

export {
    type Http1CloseReason,
    type Http1Connection,
    type Http1ConnectionId,
    type Http1ConnectionState,
    type Http1Options,
    type HttpBodyKind,
    type HttpMethod,
    type HeaderCasing,
    type HttpRequest,
    type HttpResponse,
    type InformationalResponseHook,
    type ParsedHeaderPair,
    type ParsedHeaders,
    type CookieInterceptor,
    type CookieUrl,
} from "./types.js";

export { ParsedHeadersImpl } from "./types.js";

export { assertNever, nodeRandomSource } from "./utils.js";
