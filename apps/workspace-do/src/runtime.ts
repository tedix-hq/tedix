export interface WorkspaceEventInput {
	turnId: string;
	type: string;
	data?: Record<string, unknown>;
}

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
	/** Sandbox `env`: RPC stubs or plain values, keyed by binding name. */
	env: Record<string, unknown>;
	/** Loopback stubs expect a per-script sequence number before the method arguments. */
	indexedCalls?: boolean;
	timeoutMs?: number;
}

export interface SandboxRunResult {
	ok: boolean;
	/** Calls that may have taken effect even if the script caught their errors. */
	unknownCalls?: { tool: string; count: number }[];
	/** JSON-serialisable return value of the module's default export. */
	result?: unknown;
	logs: string[];
	error?: string;
	durationMs: number;
}

export interface WorkspaceSandbox {
	run(input: SandboxRunInput): Promise<SandboxRunResult>;
}
