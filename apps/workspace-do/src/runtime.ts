export interface WorkspaceStorage {
	exec<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[];
	run(sql: string, ...params: unknown[]): void;
	get<T>(key: string): T | undefined;
	put<T>(key: string, value: T): void;
	delete(key: string): void;
	deleteKeysWithPrefix?(prefix: string): void;
}

export interface SandboxRunInput {
	/** Model-authored module source exporting `default async (env) => …`. */
	code: string;
	/**
	 * Sandbox `env`: loopback stubs keyed by binding name. Each call reaches its
	 * stub as one `{ sequence, args }` value, numbered per script.
	 */
	env: Record<string, unknown>;
	timeoutMs?: number;
	/** The script's clock and chance, kept so a replay takes the same path. */
	replay?: ScriptReplay;
}

export interface ScriptReplay {
	startedAt: number;
	seed: number[];
}

export interface SandboxRunResult {
	ok: boolean;
	/** Calls that may have taken effect even if the script caught their errors. */
	unknownCalls?: { tool: string; count: number }[];
	/** JSON-serialisable return value of the module's default export. */
	result?: unknown;
	logs: string[];
	error?: string;
	/** Not finished: every call it waits for needs an approval. */
	paused?: true;
	durationMs: number;
}

export interface WorkspaceSandbox {
	run(input: SandboxRunInput): Promise<SandboxRunResult>;
}
