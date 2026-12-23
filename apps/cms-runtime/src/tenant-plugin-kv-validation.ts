import type { TenantPluginScope } from "./tenant-plugin-scope";

export interface PluginInvocationScope extends TenantPluginScope {
	invocationId: string;
}

export interface PluginKvBridgeStub {
	kvBegin(invocationId: string): Promise<void>;
	kvEnd(invocationId: string): Promise<void>;
	kvGet(key: string): Promise<unknown>;
	kvSet(key: string, value: unknown): Promise<void>;
	kvGetVersioned(
		key: string,
	): Promise<{ value: unknown; revision: string } | null>;
	kvCompareAndSet(
		key: string,
		expectedRevision: string | null,
		value: unknown,
	): Promise<{ applied: boolean; revision?: string }>;
	kvCompareAndDelete(
		key: string,
		expectedRevision: string,
	): Promise<{ applied: boolean }>;
	kvDelete(key: string): Promise<boolean>;
	kvList(prefix?: string): Promise<Array<{ key: string; value: unknown }>>;
}

const MAX_KEY_LENGTH = 256;
const MAX_REVISION_LENGTH = 128;

export function validateKey(key: string): void {
	if (
		typeof key !== "string" ||
		!key ||
		key.length > MAX_KEY_LENGTH ||
		key.startsWith("settings:")
	) {
		throw new Error("Invalid plugin KV key");
	}
}

export function validatePrefix(prefix: string): void {
	if (
		typeof prefix !== "string" ||
		prefix.length > MAX_KEY_LENGTH ||
		prefix.startsWith("settings:")
	) {
		throw new Error("Invalid plugin KV prefix");
	}
}

export function validateRevision(revision: string): void {
	if (
		typeof revision !== "string" ||
		!revision ||
		revision.length > MAX_REVISION_LENGTH
	) {
		throw new Error("Invalid plugin KV revision");
	}
}
