import { secureEqual } from "@tedix/worker-kit/request-auth";
import { z } from "zod";
import type { DoSqlRunner } from "./brain-bridge-do";
import {
	DoSessionObjectiveStore,
	SessionObjectiveDeniedError,
	type ObjectiveRow,
	type SessionObjectiveDenial,
	type SessionStateRow,
} from "./session-objective-store-do";

export const SESSION_OBJECTIVE_PILOT_PATH = "/__admin/session-objective-pilot";

interface PilotEnv {
	SESSION_OBJECTIVE_PILOT?: string;
	SECRETS_MASTER_KEY?: string;
	GIT_SHA?: string;
}

export function isSessionObjectivePilotTarget(
	env: object,
	orgId?: string | null,
	tediId?: string | null,
): boolean {
	const { SESSION_OBJECTIVE_PILOT: target } = env as PilotEnv;
	return !!orgId && !!tediId && target === `${orgId}:${tediId}`;
}

const requestBody = z.strictObject({
	phase: z.enum(["prepare", "verify", "cleanup"]),
});

interface Fixture {
	id: string;
	instanceId: string;
	preparedAt: string;
	session: SessionStateRow;
	objective: ObjectiveRow;
}

function assertDenied(action: () => unknown, code: SessionObjectiveDenial) {
	try {
		action();
	} catch (error) {
		if (error instanceof SessionObjectiveDeniedError && error.code === code)
			return code;
		throw error;
	}
	throw new Error(`Session/objective pilot expected ${code}`);
}

export async function handleSessionObjectivePilot(
	request: Request,
	ctx: DurableObjectState,
	env: PilotEnv,
	instanceId: () => string,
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
	if (!orgId || !tediId || !isSessionObjectivePilotTarget(env, orgId, tediId))
		return new Response("Not Found", { status: 404 });

	const parsed = requestBody.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return new Response("Invalid phase", { status: 400 });
	const { phase } = parsed.data;
	const storage = ctx.storage;
	const sql = storage.sql;

	return storage.transactionSync(() => {
		if (phase === "cleanup") {
			sql.exec("DROP TABLE IF EXISTS wave_4b1_fixture");
			sql.exec("DROP TABLE IF EXISTS wave_4b1_session_states");
			sql.exec("DROP TABLE IF EXISTS wave_4b1_objectives");
			sql.exec("DROP TABLE IF EXISTS wave_4b1_session_objective_ops");
			sql.exec("DROP TABLE IF EXISTS wave_4b1_entitlement_floor");
			return Response.json({
				ok: true,
				phase,
				cleanedAt: new Date().toISOString(),
			});
		}

		sql.exec(
			"CREATE TABLE IF NOT EXISTS wave_4b1_fixture (id INTEGER PRIMARY KEY CHECK (id = 1), receipt TEXT NOT NULL)",
		);
		const saved = sql
			.exec<{ receipt: string }>(
				"SELECT receipt FROM wave_4b1_fixture WHERE id = 1",
			)
			.toArray()[0];
		const fixture = saved ? (JSON.parse(saved.receipt) as Fixture) : undefined;

		// Isolate the fixture's rows, operation ids and entitlement floor from the canonical store.
		const runner: DoSqlRunner = {
			sql<T>(
				strings: TemplateStringsArray,
				...values: (string | number | boolean | null)[]
			): T[] {
				const query = strings
					.join("?")
					.replace(
						/\bagent_(session_states|objectives|session_objective_ops|entitlement_floor)\b/g,
						"wave_4b1_$1",
					);
				if (/\bagent_/.test(query) || !/\bwave_4b1_/.test(query))
					throw new Error("Unrecognized session/objective pilot table");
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
		const store = new DoSessionObjectiveStore(runner, { orgId, tediId });
		const now = Date.now();
		const access = {
			orgId,
			tediId,
			entitlementEpoch: 2,
			entitlementExpiresAt: now + 60_000,
		};
		const id = fixture?.id ?? crypto.randomUUID();
		const sessionInput = {
			opId: `${id}:session`,
			userId: id,
			sessionKey: id,
			patch: { title: "Wave 4B1 pilot session", pinned: true, lastSeenAt: 1 },
		};
		const objectiveInput = {
			opId: `${id}:objective`,
			objective: { id, title: "Wave 4B1 pilot objective", priority: 1 },
		};
		const receipt = {
			ok: true,
			phase,
			objectId: ctx.id.toString(),
			deployedSha: env.GIT_SHA,
		};
		if (phase === "prepare") {
			if (fixture) return Response.json({ ...receipt, fixture });
			const { state: session } = store.updateSessionState(
				access,
				sessionInput,
				now,
			);
			const { objective } = store.upsertObjective(access, objectiveInput, now);
			const created: Fixture = {
				id,
				instanceId: instanceId(),
				preparedAt: new Date(now).toISOString(),
				session,
				objective,
			};
			sql.exec(
				"INSERT INTO wave_4b1_fixture (id, receipt) VALUES (1, ?)",
				JSON.stringify(created),
			);
			return Response.json({ ...receipt, fixture: created });
		}

		if (!fixture || fixture.instanceId === instanceId())
			return Response.json(
				{ ok: false, error: "restart_required" },
				{ status: 409 },
			);

		// Check the persisted floor before a fresh admission can raise it again.
		const denials = [
			assertDenied(
				() =>
					store.updateSessionState(
						{ ...access, tediId: `wrong:${tediId}` },
						sessionInput,
						now,
					),
				"wrong_tedi",
			),
			assertDenied(
				() =>
					store.upsertObjective(
						{ ...access, entitlementEpoch: 1 },
						objectiveInput,
						now,
					),
				"stale_entitlement",
			),
		];
		const persisted = () =>
			JSON.stringify([
				store.listSessionStates(access, id, now),
				store.listObjectives(access, now),
			]);
		const expected = JSON.stringify([[fixture.session], [fixture.objective]]);
		const beforeReplay = persisted();
		const session = store.updateSessionState(access, sessionInput, now);
		const objective = store.upsertObjective(access, objectiveInput, now);
		if (
			beforeReplay !== expected ||
			!session.replayed ||
			!objective.replayed ||
			JSON.stringify([[session.state], [objective.objective]]) !== expected ||
			persisted() !== expected
		) {
			throw new Error("Session/objective pilot state or replay mismatch");
		}
		return Response.json({
			...receipt,
			fixture,
			instanceId: instanceId(),
			verifiedAt: new Date(now).toISOString(),
			replay: { session: session.replayed, objective: objective.replayed },
			denials,
		});
	});
}
