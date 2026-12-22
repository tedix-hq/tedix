import type { ChatToolSpec } from "./llm";

export interface DurableCodeMcpRuntime {
	ensureSynced(options?: { force?: boolean }): Promise<void>;
	getToolSpecs(): ChatToolSpec[];
	executeTool(
		name: string,
		args: Record<string, unknown>,
		opts?: { resultAudience?: "machine" },
	): Promise<unknown>;
}

export interface ReversibleWorkspaceWrite {
	previousContent: string | null;
}

export interface DurableCodeWorkspace {
	/** These capabilities execute at the storage owner; never emulate with separate RPC reads/writes. */
	writeReversibleFile?(
		path: string,
		content: string,
	): Promise<ReversibleWorkspaceWrite>;
	restoreFile?(
		path: string,
		expectedContent: string,
		previousContent: string | null,
	): Promise<void>;
	deleteFile(path: string): Promise<boolean>;
	diffContent(path: string, content: string): Promise<string>;
	readFile(path: string): Promise<string | null>;
	writeFile(path: string, content: string): Promise<void>;
}

export function objectArgs(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	return value as Record<string, unknown>;
}

export function durableMethodName(toolName: string): string {
	return toolName.replace(/^tedix_mcp_/, "");
}

/**
 * True only when the server's own catalog rows name this exact callable and
 * every matching row declares the read risk tier. Model-authored arguments
 * never supply the classification.
 */
export function isReadTierCallable(search: unknown, callable: string): boolean {
	const rows = Array.isArray(search) ? search : objectArgs(search).results;
	if (!Array.isArray(rows)) return false;
	const matches = rows.filter((row) => objectArgs(row).callable === callable);
	return (
		matches.length > 0 &&
		matches.every(
			(row) =>
				objectArgs(objectArgs(objectArgs(row)._meta)["com.tedix/policy"])
					.riskTier === "read",
		)
	);
}
