import { PrivateDelegationCheckRuntimeRequestSchema } from "@tedix/api-contract/schemas/tedi-runtime-diagnostics";
import { secureEqual } from "@tedix/worker-kit/request-auth";
import type { DoSqlRunner } from "./brain-bridge-do";
import { DoDelegationStateStore } from "./delegation-state-store-do";

export const PRIVATE_DELEGATION_CHECK_PATH =
	"/__admin/private-delegation-check";

const TABLES = ["owner", "records", "operations"];
const SCRATCH = "private_delegation_check_";

/**
 * Run an API-built fixture owner grant through the deployed private store.
 * The store lives in scratch tables that are dropped in the same transaction,
 * so the tedi's own delegation state is never read or written.
 */
export async function handlePrivateDelegationCheck(
	request: Request,
	ctx: DurableObjectState,
	env: { SECRETS_MASTER_KEY?: string; GIT_SHA?: string },
): Promise<Response> {
	if (
		!(await secureEqual(
			request.headers.get("X-Tedix-Admin-Token"),
			env.SECRETS_MASTER_KEY,
		))
	)
		return new Response("Forbidden", { status: 403 });
	if (request.method !== "POST")
		return new Response("Method Not Allowed", { status: 405 });
	const orgId = request.headers.get("X-Tedi-Org-Id");
	const tediId = request.headers.get("X-Tedi-Id");
	if (!orgId || !tediId) return new Response("Not Found", { status: 404 });
	const parsed = PrivateDelegationCheckRuntimeRequestSchema.safeParse(
		await request.json().catch(() => null),
	);
	if (!parsed.success) return new Response("Invalid check", { status: 400 });
	const { envelope, projections } = parsed.data;

	const sql = ctx.storage.sql;
	// Dropping a table drops its indexes, including the renamed role index.
	const drop = () => {
		for (const table of TABLES)
			sql.exec(`DROP TABLE IF EXISTS ${SCRATCH}${table}`);
	};
	const pattern =
		/\bagent_delegation_(owner|records|operations|one_active_role)\b/g;
	const runner: DoSqlRunner = {
		sql<T>(
			strings: TemplateStringsArray,
			...values: (string | number | boolean | null)[]
		): T[] {
			const query = strings.join("?").replace(pattern, `${SCRATCH}$1`);
			if (/\bagent_/.test(query))
				throw new Error("Unrecognized private delegation check table");
			return sql
				.exec(
					query,
					...values.map((value) =>
						typeof value === "boolean" ? Number(value) : value,
					),
				)
				.toArray() as T[];
		},
	};

	return ctx.storage.transactionSync(() => {
		drop();
		// The outer transaction already makes the store's own writes atomic.
		const store = new DoDelegationStateStore(
			{ ...runner, transactionSync: <T>(run: () => T) => run() },
			{ orgId, tediId },
		);
		const now = Date.now();
		const access = {
			orgId,
			tediId,
			entitlementEpoch: 1,
			entitlementExpiresAt: now + 60_000,
		};
		const check = (projection: typeof projections.granted | null) =>
			store.isCurrentGrant(
				access,
				envelope,
				now,
				projection ? { orgId, projection } : undefined,
			);
		const accepted = {
			granted: check(projections.granted),
			revoked: check(projections.revoked),
			regranted: check(projections.regranted),
		};
		drop();
		return Response.json({
			ok: true,
			objectId: ctx.id.toString(),
			deployedSha: env.GIT_SHA,
			checkedAt: new Date(now).toISOString(),
			accepted,
		});
	});
}
