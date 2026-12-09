export type ExplicitModuleEntry = {
    path: string;
    args?: string[];
    runtime?: string;
};
/** Resolve only regular module files, rejecting symlinks in every module-relative component. */
export declare function moduleEntryFile(codeDir: string, path: string): string;
/** Explicit argv is passed directly to the OS; a runtime is a host program name, never a shell command. */
export declare function explicitModuleCommand(codeDir: string, entry: ExplicitModuleEntry): {
    program: string;
    argv: string[];
};
