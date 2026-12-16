import { ConnectionTokenLookupError } from "@tedix/auth/connection-token-errors";
import type { ConnectionToken } from "@tedix/auth/connections";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";

/** Descope calls in flight at once while checking every app's token. */
export const TOKEN_CHECK_CONCURRENCY = 6;

export type TokenCheckResult = {
	token: ConnectionToken | null;
	/** The lookup threw: the app's state is unknown, not "not connected". */
	failed: boolean;
};

type TokenCheck = {
	appId: string;
	tokenScope: "tenant" | "user";
	fetch: () => Promise<ConnectionToken | null>;
};

/**
 * Run the token checks with a bounded number in flight. A failed check is
 * logged with its safe lookup classification and reported as `failed` instead
 * of being folded into "no token".
 */
export async function runTokenChecks(
	checks: readonly TokenCheck[],
	message: string,
): Promise<TokenCheckResult[]> {
	const results: TokenCheckResult[] = [];
	let cursor = 0;
	const worker = async () => {
		for (;;) {
			const index = cursor++;
			const check = checks[index];
			if (!check) return;
			try {
				results[index] = { token: await check.fetch(), failed: false };
			} catch (error) {
				console.error(message, {
					appId: check.appId,
					tokenScope: check.tokenScope,
					...(error instanceof ConnectionTokenLookupError && {
						upstreamStatus: error.status,
						lookupKind: error.lookupKind,
						upstreamCode: error.upstreamCode,
					}),
					exception: safeExceptionTopology(error),
				});
				results[index] = { token: null, failed: true };
			}
		}
	};
	await Promise.all(
		Array.from(
			{ length: Math.min(TOKEN_CHECK_CONCURRENCY, checks.length) },
			worker,
		),
	);
	return results;
}
