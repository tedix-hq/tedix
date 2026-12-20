import type { DbQueryClient } from "@tedix/db/query-client";
import type {
	OrganizationAttemptError,
	OrganizationAttemptResult,
} from "@tedix/db/queries/durable-sqlite/organization-attempt-rpc";
import { AttemptLeaseError } from "./organization-attempt-lease";
import type { InteractionStorePilotHost } from "./organization-interaction-store";

/**
 * Run one lease operation and return a refusal as data, so a stale or
 * lost claim never breaks the object's input gate. Unknown failures throw.
 * The optional local precheck can refuse a call before the shared store opens.
 */
export async function attemptCall<T>(
	host: InteractionStorePilotHost,
	orgId: string,
	operation: (sql: SqlStorage, db: DbQueryClient) => Promise<T>,
	precheck?: (sql: SqlStorage) => void,
): Promise<OrganizationAttemptResult<T>> {
	host.requirePilot(orgId);
	const sql = host.store(orgId);
	const refusal = (error: unknown) => {
		const detail = attemptErrorDetail(error);
		if (!detail) throw error;
		return { error: detail };
	};
	return host.serialized(async () => {
		try {
			precheck?.(sql);
		} catch (error) {
			return refusal(error);
		}
		return host.withShared(async (db) => {
			try {
				return { ok: await operation(sql, db) };
			} catch (error) {
				return refusal(error);
			}
		});
	});
}

const ATTEMPT_ERROR_NAMES = new Set([
	"WorkFactoryError",
	"WorkControlError",
	"WorkAdmissionError",
	"WorkAdmissionSpecificationError",
]);

function attemptErrorDetail(error: unknown): OrganizationAttemptError | null {
	if (error instanceof AttemptLeaseError) return error.detail;
	if (!(error instanceof Error) || !ATTEMPT_ERROR_NAMES.has(error.name))
		return null;
	const fields = error as Error & {
		code?: string;
		rejectionCode?: string;
		missingResourceKeys?: string[];
	};
	return {
		name: error.name,
		code: String(fields.code),
		message: error.message,
		rejectionCode: fields.rejectionCode,
		missingResourceKeys: fields.missingResourceKeys,
	};
}
