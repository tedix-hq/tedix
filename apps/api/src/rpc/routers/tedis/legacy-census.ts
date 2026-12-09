/**
 * Platform-admin read-only legacy census of tedi-runtime objects.
 *
 * apps/api → `TEDI_SERVICE` (apps/tedi edge) → apps/tedi-runtime
 * `/__internal/legacy-census`, which reads each object's storage without
 * starting it (apps/tedi-runtime/src/legacy-census.ts). One call covers one
 * page of object ids; the ops script pages the Cloudflare inventory.
 */

import {
	TediLegacyCensusResponseSchema,
	type TediLegacyCensusResponse,
} from "@tedix/api-contract/schemas/tedi";
import { assertPlatformAdminOrServiceBinding } from "./rebind";
import { AUTHZ, authedTedisOs, createError, ErrorCodes } from "./helpers";

const LEGACY_CENSUS_URL = "http://tedi/__internal/legacy-census";
const LEGACY_CENSUS_TIMEOUT_MS = 150_000;

/** Fail closed on transport, status, shape, or a page that does not add up. */
export function legacyCensusFromResponse(
	result: { ok: boolean; status: number; json: unknown } | { error: string },
	requested: number,
): TediLegacyCensusResponse {
	if ("error" in result)
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			`Runtime legacy census unavailable: ${result.error}`,
		);
	if (!result.ok)
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			`Runtime legacy census returned status ${result.status}`,
		);
	const parsed = TediLegacyCensusResponseSchema.safeParse(result.json);
	const page = parsed.success ? parsed.data.page : null;
	if (
		!parsed.success ||
		!page ||
		page.requested !== requested ||
		page.inspected + page.unreadable + page.invalidIds !== requested
	)
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			"Runtime legacy census returned an unexpected payload",
		);
	return parsed.data;
}

export const inspectRuntimeLegacyCensusProcedure =
	authedTedisOs.inspectRuntimeLegacyCensus
		.use(AUTHZ.platformAdmin)
		.handler(async ({ input, context }) => {
			assertPlatformAdminOrServiceBinding(context);
			const service = context.env.TEDI_SERVICE;
			if (!service)
				throw createError(
					ErrorCodes.BAD_GATEWAY,
					"Runtime legacy census unavailable: tedi service unbound",
				);
			let result:
				| { ok: boolean; status: number; json: unknown }
				| {
						error: string;
				  };
			try {
				const response = await service.fetch(LEGACY_CENSUS_URL, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Service-Binding": "true",
					},
					body: JSON.stringify({ objectIds: input.objectIds }),
					signal: AbortSignal.timeout(LEGACY_CENSUS_TIMEOUT_MS),
				});
				let json: unknown = null;
				try {
					json = await response.json();
				} catch {
					json = null;
				}
				result = { ok: response.ok, status: response.status, json };
			} catch (error) {
				result = {
					error:
						error instanceof Error && error.name === "TimeoutError"
							? "timeout"
							: "transport_failure",
				};
			}
			return legacyCensusFromResponse(result, input.objectIds.length);
		});
