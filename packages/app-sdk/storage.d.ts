import { Database, type DatabaseOptions } from "bun:sqlite";
type Json = null | boolean | number | string | Json[] | {
    [key: string]: Json;
};
/** Run on a quiescent database before publishing the converted data. */
export declare function checkIntegrity(db: Database): void;
/** Await this from the manifest's offline entry. Throw to reject the staged copy. */
export declare function runMigration(from: number, to: number, convert: (directory: string) => void | Promise<void>): Promise<void>;
declare function access(data: string | undefined, content: string | undefined): {
    kv: {
        get(key: string): Json | undefined;
        set(key: string, value: Json): void;
        delete(key: string): boolean;
    };
    /** Requires manifest content. Store the returned ID alongside the application record. */
    blob: {
        put(bytes: Uint8Array | AsyncIterable<Uint8Array>): Promise<string>;
        stream(id: string): AsyncGenerator<Uint8Array>;
        get(id: string): Promise<Uint8Array | undefined>;
        delete(id: string): Promise<boolean>;
    };
};
type Rebuild = (input: {
    name: string;
    sources: string[];
    output: string;
}) => void | Promise<void>;
declare function prepareDerived(handlers: Record<string, Rebuild>): Promise<void>;
type Access = ReturnType<typeof access>;
declare function resource(name: string, kind: "kv"): Access["kv"];
declare function resource(name: string, kind: "blob"): Access["blob"];
declare function resource(name: string, kind: "sqlite"): (options?: DatabaseOptions) => Database;
declare function resource(name: string, kind: "tree" | "derived" | "cache" | "temporary"): string;
export type Resource<K> = K extends keyof Access ? Access[K] : K extends "sqlite" ? (options?: DatabaseOptions) => Database : string;
export declare function declaredResource(name: string): string | {
    get(key: string): Json | undefined;
    set(key: string, value: Json): void;
    delete(key: string): boolean;
} | {
    put(bytes: Uint8Array | AsyncIterable<Uint8Array>): Promise<string>;
    stream(id: string): AsyncGenerator<Uint8Array>;
    get(id: string): Promise<Uint8Array | undefined>;
    delete(id: string): Promise<boolean>;
} | ((options?: DatabaseOptions) => Database);
export declare const storage: {
    resource: typeof resource;
    prepareDerived: typeof prepareDerived;
};
export {};
