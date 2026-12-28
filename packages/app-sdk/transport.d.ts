export type LoopbackHttpEndpoint = {
    endpoint: string;
    token: string;
};
export type LoopbackChannelOptions = {
    onMessage(value: unknown): void;
    onDisconnect?(error: Error): void;
    unix?: boolean;
    authTimeoutMs?: number;
    maxPendingConnections?: number;
};
export type LoopbackChannel = {
    endpoint: string;
    token: string;
    ready: Promise<void>;
    closedWithError: Promise<Error>;
    httpReady: Promise<LoopbackHttpEndpoint>;
    connected(): boolean;
    send(value: unknown, beforeWrite?: () => void): void;
    close(): Promise<void>;
};
export type LoopbackConnection = {
    ready: Promise<void>;
    send(value: unknown): void;
    close(): Promise<void>;
};
/** A single authenticated module connection; unauthenticated peers cannot claim its identity. */
export declare function createLoopbackChannel({ unix, onMessage, onDisconnect, authTimeoutMs, maxPendingConnections }: LoopbackChannelOptions): Promise<LoopbackChannel>;
/** SDK side of the identical protocol. Application sends wait for the server's ready ACK. */
export declare function connectLoopbackChannel({ endpoint, token, onMessage, onDisconnect }: {
    endpoint: string;
    token: string;
    onMessage(value: unknown): void;
    onDisconnect?(error: Error): void;
}): LoopbackConnection;
export declare const MAX_HTTP_TRANSFER_BYTES: number;
type TransferMethod = "GET" | "POST";
export type HttpTransfer = {
    port: number;
    token: string;
};
/** Short-lived, single-use loopback transfers granted by the owning module's tool. */
export declare function createHttpTransfers(): {
    offer(method: TransferMethod, serve: (request: Request) => Response | Promise<Response>, token?: string): HttpTransfer;
    close(): void;
};
export declare function boundedUpload(request: Request, limit?: number): ReadableStream<Uint8Array<ArrayBufferLike>>;
export {};
