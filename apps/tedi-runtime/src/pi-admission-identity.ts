import { findRuntimeAdmissionIdentity } from "@tedix/db/queries/durable-sqlite/runtime-admission";
import { openRuntimeAdmissionStore } from "@tedix/db/runtime-admission-store/store";

/** The accepted run identity row from runtime admission storage, if recorded. */
export function admissionIdentity(
	storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
	runId: string,
): { record: string; input: string } | undefined {
	return findRuntimeAdmissionIdentity(
		openRuntimeAdmissionStore(storage),
		runId,
	);
}

export function admissionJson(value: unknown): string | undefined {
	return JSON.stringify(value, (_key, item: unknown) =>
		item && typeof item === "object" && !Array.isArray(item)
			? Object.fromEntries(
					Object.entries(item).sort(([a], [b]) => a.localeCompare(b)),
				)
			: item,
	);
}
