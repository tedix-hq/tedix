import type { Env } from "./env.ts";
import { hyperdriveQuery } from "./hyperdrive-query.ts";

const actions = [
	"acquire",
	"activate",
	"assert",
	"deactivate",
	"inspect",
	"release",
] as const;
type Action = (typeof actions)[number];

const state = "public.ship_lock_state";
// Row locking requires a writable primary; the STABLE recovery check also
// excludes these SELECTs from Hyperdrive's immutable-query cache.
const primary = "singleton AND NOT pg_is_in_recovery()";

// Temporary: turns grants on, or off again before the first grant. The values
// name what the operator must have checked, because this Worker cannot see D1.
const confirmations = {
	activate: "d1-fence-verified",
	deactivate: "before-first-grant",
} as const;

function isSwitch(action: Action): action is keyof typeof confirmations {
	return Object.hasOwn(confirmations, action);
}

export function shipLockAction(path: string) {
	return actions.find((action) => path === `/ship-lock/${action}`);
}

function object(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: string[]) {
	return (
		Object.keys(value).length === keys.length &&
		keys.every((key) => Object.hasOwn(value, key))
	);
}

function surface(value: unknown): value is string {
	return typeof value === "string" && /^[a-z][a-z0-9-]{0,127}$/.test(value);
}

function jobId(value: unknown) {
	return typeof value === "string" && /^[1-9][0-9]{0,19}$/.test(value);
}

function tuple(value: unknown) {
	if (
		!object(value) ||
		!exactKeys(value, [
			"surface",
			"owner_token",
			"target_sha",
			"started_at",
			"github_run_id",
			"github_job_id",
		])
	)
		return false;
	return (
		surface(value.surface) &&
		typeof value.owner_token === "string" &&
		/^[a-zA-Z0-9_-]{1,128}$/.test(value.owner_token) &&
		typeof value.target_sha === "string" &&
		/^[a-f0-9]{40}$/.test(value.target_sha) &&
		typeof value.started_at === "number" &&
		Number.isSafeInteger(value.started_at) &&
		value.started_at > 0 &&
		((value.github_run_id === null && value.github_job_id === null) ||
			(jobId(value.github_run_id) && jobId(value.github_job_id)))
	);
}

function statement(action: Action, body: unknown) {
	if (!object(body)) return;
	if (isSwitch(action)) {
		if (!exactKeys(body, ["confirm"]) || body.confirm !== confirmations[action])
			return;
		const [to, from] =
			action === "activate" ? ["true", "NOT active"] : ["false", "active"];
		return {
			sql: `UPDATE ${state} SET active = ${to} WHERE ${primary} AND ${from}
				AND NOT ever_granted AND holders = '{}'::jsonb RETURNING active`,
			params: [],
		};
	}
	if (action === "inspect") {
		if (!exactKeys(body, ["surface"]) || !surface(body.surface)) return;
		return {
			sql: `SELECT active, ever_granted, holders -> $1::text AS holder FROM ${state} WHERE ${primary} FOR SHARE`,
			params: [body.surface],
		};
	}
	const takeover = action === "acquire" && Object.hasOwn(body, "previous");
	if (
		!exactKeys(body, takeover ? ["holder", "previous"] : ["holder"]) ||
		!object(body.holder) ||
		!tuple(body.holder)
	)
		return;
	const holder = body.holder;
	const params = [holder.surface, holder];
	const current = "holders -> $1::text";
	const same = `${current} = $2::jsonb`;
	const where = `${primary} AND active`;
	if (action === "assert")
		return {
			sql: `SELECT true AS ok FROM ${state} WHERE ${where} AND ${same} FOR SHARE`,
			params,
		};
	if (action === "release")
		return {
			sql: `UPDATE ${state} SET holders = holders - $1::text WHERE ${where} AND ${same} RETURNING true AS ok`,
			params,
		};
	let available = `${current} IS NULL`;
	if (takeover) {
		const previous = body.previous;
		if (
			!object(previous) ||
			!tuple(previous) ||
			previous.surface !== holder.surface ||
			previous.owner_token === holder.owner_token ||
			previous.github_job_id === null
		)
			return;
		params.push(previous);
		available = `${current} = $3::jsonb`;
	}
	return {
		sql: `UPDATE ${state} SET holders = jsonb_set(holders, ARRAY[$1::text], $2::jsonb), ever_granted = true
			WHERE ${where} AND (${available} OR ${same}) RETURNING true AS ok`,
		params,
	};
}

function reply(status: number, body: unknown) {
	return Response.json(body, {
		status,
		headers: { "Cache-Control": "no-store" },
	});
}

export async function handleShipLock(
	action: Action,
	request: Request,
	env: Env,
) {
	const command = statement(action, await request.json().catch(() => null));
	if (!command || new URL(request.url).search)
		return reply(400, { error: "invalid_request" });
	try {
		const { query, end } = hyperdriveQuery(env.HYPERDRIVE.connectionString);
		try {
			const { rows } = await query(command.sql, command.params);
			if (rows.length === 1) return reply(200, rows[0]);
			if (isSwitch(action) && !rows.length) {
				const flags = await query(
					`SELECT active, ever_granted FROM ${state} WHERE ${primary} FOR SHARE`,
					[],
				);
				return flags.rows.length === 1
					? reply(409, { error: "switch_refused", ...flags.rows[0] })
					: reply(503, { error: "lock_unavailable" });
			}
			if (action !== "inspect" && !rows.length)
				return reply(409, { error: "not_owned_or_disabled" });
		} finally {
			await end();
		}
	} catch {
		// No database details (including owner tokens) in error responses.
	}
	return reply(503, { error: "lock_unavailable" });
}
