/** 请求体读取的最小结构（官方 webServer 的 req 收窄：只用 data/end/error/destroy）。 */
export interface BodyRequest {
    on(event: string, listener: (chunk?: unknown) => void): unknown;
    destroy?(): void;
}
/** JSON 响应写出的最小结构。 */
export interface JsonResponseSink {
    writeHead(status: number, headers: Record<string, string>): unknown;
    end(body: string): unknown;
}
/**
 * 请求流异常（读取过程中 req 的 `error` 事件）。
 * 用稳定的 name 而非 instanceof 单个模块实例来分类：调用方（两个边界）据此把
 * 「客户端请求体未完整送达」判为调用方错误，而不是内部故障（D05-01）。
 */
export declare class RequestStreamError extends Error {
    constructor(message: string);
}
/** 是否请求流异常（跨边界分类用）。 */
export declare function isRequestStreamError(error: unknown): boolean;
/**
 * 读取请求体为 UTF-8 文本。
 *
 * 超限即 reject（以调用方注入的 errorOf 构造错误）并 destroy 请求；`settled` 保证
 * 无论超限、结束、异常还是客户端中断，只结算一次（后续块不再进入缓冲）。
 * 弱网加固（BUG-6）：官方 `IncomingMessage` 在客户端断开时可能只发 `aborted` 而
 * 不发 `error`/`end`，故必须监听 `aborted` 并主动 reject，否则读体 Promise 永久悬挂。
 */
export declare function readRequestBody(req: BodyRequest, options: {
    limit: number;
    errorOf(limit: number): Error;
}): Promise<string>;
/** 写出 JSON 响应（两个边界的公共形态：UTF-8 + no-store）。 */
export declare function sendJsonResponse(res: JsonResponseSink, status: number, payload: unknown): void;
