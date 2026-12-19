import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	APP_SERVER_STORAGE_VALUE_LIMIT,
	type AppServerStorageRecord,
} from "@tedix/api-contract/schemas/os-app-runtime";

export type AppServerStorageRequest = { session: string } & (
	| { operation: "list"; prefix?: string; after?: string; limit: number }
	| { operation: "delete"; key: string }
);

/** The API validates values again; `unknown` keeps RPC stub types shallow. */
export type AppServerStorageReply =
	| { deleted: boolean }
	| {
			items: Array<Omit<AppServerStorageRecord, "value"> & { value: unknown }>;
			nextAfter: string | null;
	  };

interface AppStorageFacet {
	storageList(
		prefix: string | null,
		after: string | null,
		limit: number,
	): Promise<unknown>;
	storageDelete(key: string): Promise<unknown>;
}

export async function proxyAppStorage(
	facet: unknown,
	input: AppServerStorageRequest,
): Promise<AppServerStorageReply> {
	const storage = facet as AppStorageFacet;
	if (input.operation === "delete")
		return { deleted: (await storage.storageDelete(input.key)) === true };
	return storagePage(
		await storage.storageList(
			input.prefix ?? null,
			input.after ?? null,
			input.limit,
		),
		input.limit,
	);
}

/**
 * One page of an app's storage, checked like any reply from app code: the
 * app's own isolate produced it, so its shape and sizes are not trusted.
 */
function storagePage(reply: unknown, limit: number) {
	const malformed = () => new Error("App storage reply was malformed");
	if (!Array.isArray(reply) || reply.length > limit + 1) throw malformed();
	const items = reply.map((entry): AppServerStorageRecord => {
		if (!Array.isArray(entry) || entry.length !== 3) throw malformed();
		const [key, json, size] = entry as unknown[];
		if (
			typeof key !== "string" ||
			key.length === 0 ||
			key.length > 2048 ||
			typeof size !== "number" ||
			!Number.isSafeInteger(size) ||
			size < 0
		)
			throw malformed();
		if (json === null)
			return size > APP_SERVER_STORAGE_VALUE_LIMIT
				? { key, value: null, size, omitted: "too_large" }
				: { key, value: null, size: 0, omitted: "not_json" };
		if (
			typeof json !== "string" ||
			json.length > APP_SERVER_STORAGE_VALUE_LIMIT
		)
			throw malformed();
		return { key, value: JSON.parse(json) as JsonValue, size: json.length };
	});
	const visible = items.slice(0, limit);
	return {
		items: visible,
		nextAfter: items.length > limit ? visible.at(-1)!.key : null,
	};
}
