import { providerExecutionAttempts } from "../../schema/provider-executions";
import {
	prepareProviderExecutionAdmission,
	buildProviderExecutionInsertStatement,
	findProviderExecutionAdmission,
} from "../provider-executions";
import {
	ProviderExecutionOriginSchema,
	providerDeploymentScope,
	type ProviderExecutionOrigin,
} from "@tedix/api-contract/schemas/provider-execution";
import { sql, type SQL } from "drizzle-orm";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, it, expect } from "vite-plus/test";
import { createDbClient, type DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedPGlite } from "../../test/pglite-facade";
import { schemaDdl } from "../../test/schema-ddl";
import { organizationMembers } from "../../schema/organization-members";
import { organizations } from "../../schema/organizations";
import { tedis } from "../../schema/tedis";
import { billingAccounts, billingPlanVersions } from "../../schema/billing";
import {
	billingHistoricalExposures,
	billingHistoricalDecisions,
} from "../../schema/billing-provider-costs";
import { billingUsageReservations } from "../../schema/billing-usage";
import {
	FiniteExecutionAuthorizationSchema,
	FiniteExecutionRevocationSchema,
	HistoricalExposureSchema,
	HistoricalFreshDecisionSchema,
	type HistoricalExposure,
} from "@tedix/api-contract/schemas/billing-historical-exposure";
import {
	recordFiniteExecutionAuthorization,
	recordFiniteExecutionRevocation,
	readFiniteExecutionAuthorizationForHuman,
	finiteExecutionEligibilityPredicate,
	nativeExecutionEligibilityPredicate,
	recordHistoricalExposure,
	recordHistoricalDecision,
	historicalExposureSet,
	historicalRequestHash,
} from "./historical-exposure";
const org = "00000000-0000-4000-8000-000000000001",
	tedi = "00000000-0000-4000-8000-000000000002",
	user = "00000000-0000-4000-8000-000000000003",
	plan = "00000000-0000-4000-8000-000000000004";
const iso = (n: number) => new Date(Date.now() + n).toISOString();
type Store = "d1" | "postgres";
type Row = Record<string, unknown>;
const isWrite = (query: string) => /^\s*(insert|update|delete)\b/i.test(query);
/** Write round trips since the last setup: D1 statements, Postgres batches. */
let writes = 0;
// One migrated PGlite per file; each setup truncates it, so fixtures never overlap.
let pglite: Awaited<ReturnType<typeof createMigratedPGlite>> | undefined;
async function openStore(store: Store) {
	writes = 0;
	if (store === "postgres") {
		pglite ??= await createMigratedPGlite({
			onBatch: (statements) => {
				if (statements.some((s) => isWrite(s.sql))) writes++;
			},
		});
		const { engine, db } = pglite;
		await engine.exec(
			"TRUNCATE organizations, billing_plan_versions, organization_members, tedis, billing_accounts, billing_historical_exposures, billing_historical_decisions, provider_execution_attempts, billing_usage_reservations CASCADE",
		);
		await db
			.insert(coreTable(db, organizations))
			.values({ id: org, name: "Test", slug: "test" });
		const numbered = (query: string) => {
			let i = 0;
			return query.replace(/\?/g, () => `$${++i}`);
		};
		return {
			db: db as DbClient,
			run: async (query: string, ...params: unknown[]) => {
				await engine.query(numbered(query), params);
			},
			all: async (query: string, ...params: unknown[]) =>
				(await engine.query<Row>(numbered(query), params)).rows,
			setAuthority: (id: string) =>
				engine.query(
					`UPDATE billing_historical_decisions SET payload=jsonb_set(payload,'{authority}','"records_only"') WHERE id=$1`,
					[id],
				),
			// The Postgres migrations do not carry historical_decision_kind yet.
			bypassChecks: async () => {},
		};
	}
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys=OFF");
	sqlite.exec(
		schemaDdl(
			organizationMembers,
			tedis,
			billingAccounts,
			billingPlanVersions,
			billingHistoricalExposures,
			billingHistoricalDecisions,
			providerExecutionAttempts,
			billingUsageReservations,
		),
	);
	return {
		db: createDbClient(
			createD1Facade(sqlite, {
				onPrepare: (query) => {
					if (isWrite(query)) writes++;
				},
			}),
		),
		run: async (query: string, ...params: unknown[]) => {
			sqlite.prepare(query).run(...(params as never[]));
		},
		all: async (query: string, ...params: unknown[]) =>
			sqlite.prepare(query).all(...(params as never[])) as Row[],
		setAuthority: async (id: string) => {
			sqlite
				.prepare(
					"UPDATE billing_historical_decisions SET payload=json_set(payload,'$.authority','records_only') WHERE id=?",
				)
				.run(id);
		},
		// Fault injection bypasses physical CHECKs to test retained damaged projections, not valid new writes.
		bypassChecks: async () => {
			sqlite.exec("PRAGMA ignore_check_constraints=ON");
		},
	};
}
async function setup(store: Store) {
	const raw = await openStore(store);
	const db = raw.db;
	await db.insert(coreTable(db, organizationMembers)).values({
		id: "member",
		organizationId: org,
		userId: user,
		descopeUserId: "human",
		email: "human@example.test",
		role: "owner",
		status: "active",
	});
	await db.insert(coreTable(db, tedis)).values({
		id: tedi,
		organizationId: org,
		slug: "test",
		name: "Test",
		isolateAgentId: "canonical",
	});
	const start = iso(-86400000),
		end = iso(86400000);
	await db.insert(coreTable(db, billingPlanVersions)).values({
		id: plan,
		planKey: "starter",
		version: 1,
		status: "active",
		name: "Starter",
		maxTedis: 1,
		maxCronJobsPerTedi: 1,
		maxIterationsPerTask: 1,
		effectiveAt: start,
	});
	await db.insert(coreTable(db, billingAccounts)).values({
		organizationId: org,
		planVersionId: plan,
		status: "active",
		billingMode: "internal",
		periodStart: start,
		periodEnd: end,
	});
	const funding = {
		accountId: org,
		entitlementVersion: 1,
		settlementMode: "managed" as const,
		billingMode: "internal" as const,
		status: "active" as const,
		planVersionId: plan,
		planVersion: 1,
		periodStart: start,
		periodEnd: end,
		stripeEnvironment: null,
	};
	const exposure = async (op = "exposure", gen = 1) =>
		HistoricalExposureSchema.parse({
			id: crypto.randomUUID(),
			organizationId: org,
			tediId: tedi,
			rootObjectName: "canonical",
			rootObjectId: "a".repeat(64),
			targetPath: [],
			objectName: "canonical",
			objectId: "a".repeat(64),
			className: "AgentTediDO",
			generation: gen,
			snapshotId: String(gen).repeat(64),
			sourceHash: "b".repeat(64),
			manifestHash: null,
			originalRunId: null,
			originalWorkId: null,
			originalPeriod: null,
			usage: null,
			costMicros: null,
			effects: "UNKNOWN",
			exposure: "UNKNOWN",
			workflowCount: 2,
			fiberCount: 3,
			identityCount: 4,
			observedBy: "human",
			observedUserId: user,
			observedAt: iso(0),
			requestHash: await historicalRequestHash(op),
		});
	const first = await exposure();
	await recordHistoricalExposure(db, {
		operationId: "exposure",
		payload: first,
	});
	const decision = async (op = "decision", rev = 0) => {
		const set = await historicalExposureSet(db, org, tedi);
		const input = {
			tediId: tedi,
			operationId: op,
			objectId: "a".repeat(64),
			expectedRevision: rev,
			exposureSetHash: set.hash,
			permittedGeneration: 3,
			permittedClasses: ["AgentTediDO"],
			funding,
			expiresAt: iso(3600000),
			acknowledgeUnboundedUnknownExposure: true,
		};
		const p = HistoricalFreshDecisionSchema.parse({
			id: crypto.randomUUID(),
			organizationId: org,
			tediId: tedi,
			revision: rev + 1,
			kind: "decision",
			decisionId: null,
			recordedBy: "human",
			recordedUserId: user,
			recordedAt: iso(0),
			requestHash: await historicalRequestHash(input),
			input,
			authority: "records_only",
		});
		return { p, set };
	};
	const decisionCount = async () =>
		Number(
			(
				await raw.all("SELECT count(*) AS n FROM billing_historical_decisions")
			)[0]!.n,
		);
	return { ...raw, store, first, exposure, decision, funding, decisionCount };
}
type Db = DbClient;
type FiniteGrant = ReturnType<typeof FiniteExecutionAuthorizationSchema.parse>;
const allowedBy = async (db: Db, predicate: SQL) =>
	Number(
		(
			(await db.all(
				sql`SELECT CASE WHEN ${predicate} THEN 1 ELSE 0 END AS allowed`,
			)) as { allowed: number }[]
		)[0]!.allowed,
	);
const nativeWindow = () => ({
	authorizedAt: iso(0),
	sendBefore: iso(30000),
	settlementMode: "managed",
});
const pinChanges = {
	member: "UPDATE organization_members SET status='deactivated'",
	custody: "UPDATE tedis SET isolate_agent_id='changed'",
	funding: "UPDATE billing_accounts SET entitlement_version=2",
	period: `UPDATE billing_accounts SET period_end='${iso(-1)}'`,
	set: "UPDATE billing_historical_exposures SET source_hash='changed'",
};
async function recordsOnlyRevocation(decisionId: string, operationId: string) {
	const input = { tediId: tedi, operationId, expectedRevision: 1, decisionId };
	return HistoricalFreshDecisionSchema.parse({
		id: crypto.randomUUID(),
		organizationId: org,
		tediId: tedi,
		revision: 2,
		kind: "revocation",
		decisionId,
		recordedBy: "human",
		recordedUserId: user,
		recordedAt: iso(0),
		requestHash: await historicalRequestHash(input),
		input,
		authority: "records_only",
	});
}
const identity = {
	provider: "workers-ai" as const,
	requestModel: "@cf/test",
	gatewayAccountId: "account",
	gatewayId: "gateway",
	transportKind: "workers-ai-binding" as const,
	apiKind: "workers-ai-chat" as const,
	providerResource: null,
	providerOrigin: null,
	deployment: null,
};
const leafHop = (name: string, objectId: string) => ({
	className: "ConversationFacet",
	name,
	identityVersion: "path-v2" as const,
	identityName: name,
	objectId,
	registryHash: "e".repeat(64),
	parentGeneration: 1,
});
const humanHash = (input: unknown) =>
	historicalRequestHash([org, "human", user, input]);
const auditedExposureHash = (e: HistoricalExposure, operationId: string) =>
	historicalRequestHash([
		org,
		e.observedBy,
		e.observedUserId,
		{
			tediId: tedi,
			operationId,
			rootObjectId: e.rootObjectId,
			objectId: e.objectId,
			targetPath: e.targetPath,
			expectedGeneration: e.generation,
			snapshotId: e.snapshotId,
			sourceHash: e.sourceHash,
		},
	]);
async function nextGrant(
	grant: FiniteGrant,
	operationId: string,
	expectedRevision: number,
) {
	const input = { ...grant.input, operationId, expectedRevision };
	return FiniteExecutionAuthorizationSchema.parse({
		...grant,
		id: crypto.randomUUID(),
		revision: expectedRevision + 1,
		input,
		requestHash: await humanHash(input),
	});
}
async function finiteRevocation(
	grant: FiniteGrant,
	operationId: string,
	expectedRevision = 1,
) {
	const input = {
		kind: "revoke_fresh_execution" as const,
		tediId: tedi,
		operationId,
		authorizationId: grant.id,
		expectedRevision,
	};
	const event = FiniteExecutionRevocationSchema.parse({
		id: crypto.randomUUID(),
		organizationId: org,
		tediId: tedi,
		revision: expectedRevision + 1,
		kind: "revocation",
		decisionId: grant.id,
		input,
		freshRootName: "fresh",
		freshRootId: grant.input.freshRootId,
		recordedBy: "human",
		recordedUserId: user,
		recordedAt: iso(0),
		requestHash: "0".repeat(64),
		authority: "finite_execution_permit",
	});
	// The stored digest covers the parsed input, whose key order the schema sets.
	event.requestHash = await humanHash(event.input);
	return event;
}

async function finiteFixture(store: Store) {
	const f = await setup(store);
	await f.run("UPDATE tedis SET isolate_agent_id='fresh' WHERE id=?", tedi);
	const set = await historicalExposureSet(f.db, org, tedi);
	const input = {
		kind: "authorize_fresh_execution" as const,
		tediId: tedi,
		operationId: "finite",
		expectedRevision: 0,
		exposureSetHash: set.hash,
		freshRootName: "fresh",
		freshRootId: "d".repeat(64),
		preparedGeneration: 7,
		executionGeneration: 8,
		leafScopes: [
			{ className: "ConversationFacet" as const, generations: [1, 2] },
		],
		funding: f.funding,
		maxSendDurationSeconds: 60,
		expiresAt: iso(3600000),
		acknowledgeUnboundedUnknownExposure: true,
		acknowledgeOutstandingSendWindowAfterRevocation: true,
	};
	const grant = FiniteExecutionAuthorizationSchema.parse({
		id: crypto.randomUUID(),
		organizationId: org,
		tediId: tedi,
		revision: 1,
		kind: "decision",
		decisionId: null,
		recordedBy: "human",
		recordedUserId: user,
		recordedAt: iso(0),
		requestHash: await humanHash(input),
		input,
		authority: "finite_execution_permit",
		preparation: {
			state: "held",
			generation: 7,
			inspectionHash: "c".repeat(64),
			receiver: "raw-cutover-v1",
		},
		exposures: set.rows.map((r) => r.payload),
		exposureOperations: set.rows.map((r) => ({
			id: r.id,
			operationId: r.operationId,
		})),
	});
	const origin = {
		rootObjectId: grant.input.freshRootId,
		rootObjectName: "fresh",
		rootGeneration: 8,
		objectId: grant.input.freshRootId,
		className: "AgentTediDO",
		generation: 8,
		settlementMode: "managed",
		sendBefore: iso(30000),
	};
	const eligible = async (g = grant, o = origin) =>
		allowedBy(f.db, await finiteExecutionEligibilityPredicate(f.db, g, o));
	return { ...f, grant, origin, eligible };
}

async function verifiedNativeFixture(store: Store, fresh = false) {
	const f = fresh ? await finiteFixture(store) : await setup(store);
	const e = f.first;
	e.requestHash = await auditedExposureHash(e, "exposure");
	await f.run(
		"UPDATE billing_historical_exposures SET payload=?,request_hash=?",
		JSON.stringify(e),
		e.requestHash,
	);
	const owner = {
		orgId: org,
		tediId: tedi,
		objectId: fresh ? "d".repeat(64) : "a".repeat(64),
	};
	const root = {
		owner,
		objectName: fresh ? "fresh" : "canonical",
		className: "AgentTediDO",
		path: [],
		generation: fresh ? 8 : 0,
	};
	const selected = {
		owner,
		className: "AgentTediDO",
		identityName: root.objectName,
		facetName: null,
		path: [],
		generation: root.generation,
	};
	const accepted = {
		owner,
		runId: "run",
		sessionKey: "session",
		principalId: "human",
		inputHash: "e".repeat(64),
		requestHash: "f".repeat(64),
		generation: 8,
	};
	const origin = ProviderExecutionOriginSchema.parse(
		fresh
			? {
					kind: "accepted_native",
					root: { ...root, accepted },
					selected: { ...selected, accepted },
					operation: null,
					configurationHash: null,
				}
			: {
					kind: "unselected_native",
					root,
					selected,
					configurationHash: "c".repeat(64),
				},
	);
	const predicate = (o: ProviderExecutionOrigin = origin, g?: FiniteGrant) =>
		nativeExecutionEligibilityPredicate(f.db, o, g ?? null, nativeWindow());
	const allowed = async (o?: ProviderExecutionOrigin) =>
		allowedBy(f.db, await predicate(o));
	return { ...f, origin, predicate, allowed };
}

async function finiteProviderFixture(
	store: Store,
	mode: "managed" | "external" | "disabled" = "managed",
) {
	const f = await verifiedNativeFixture(store, true);
	if (!("grant" in f)) throw new Error("Missing test grant");
	const baseGrant = FiniteExecutionAuthorizationSchema.parse(f.grant);
	const set = await historicalExposureSet(f.db, org, tedi);
	const input = {
		...baseGrant.input,
		exposureSetHash: set.hash,
		funding: { ...baseGrant.input.funding, settlementMode: mode },
	};
	const grant = FiniteExecutionAuthorizationSchema.parse({
		...baseGrant,
		input,
		requestHash: await humanHash(input),
		exposures: set.rows.map((r) => r.payload),
	});
	expect(await recordFiniteExecutionAuthorization(f.db, grant)).not.toBeNull();
	const prepared = await prepareProviderExecutionAdmission(
		f.db,
		{
			...identity,
			id: "execution",
			organizationId: org,
			tediId: tedi,
			source: "kernel",
			runId: "run",
			idempotencyKey: "finite-provider",
			settlementMode: mode,
			billingReservationId: mode === "managed" ? "reservation" : null,
			authorizedAt: iso(0),
			sendBefore: iso(30000),
			deploymentScope: providerDeploymentScope(identity),
		},
		f.origin,
		grant,
	);
	// Managed credits are held by the organization wallet; the SQL fence is
	// where the finite permit guard is enforced, in every settlement mode.
	const insert = () =>
		buildProviderExecutionInsertStatement(
			f.db,
			prepared.execution,
			prepared.guard,
		);
	const attempts = async () =>
		Number(
			(await f.all("SELECT count(*) AS n FROM provider_execution_attempts"))[0]!
				.n,
		);
	const guarded = () =>
		findProviderExecutionAdmission(
			f.db,
			org,
			"finite-provider",
			prepared.guard,
		);
	return { ...f, grant, prepared, insert, attempts, guarded };
}
async function changeFiniteProvider(
	f: Awaited<ReturnType<typeof finiteProviderFixture>>,
	change: string,
) {
	if (change in pinChanges)
		return f.run(pinChanges[change as keyof typeof pinChanges]);
	expect(
		await recordFiniteExecutionRevocation(
			f.db,
			await finiteRevocation(f.grant, "revoke-provider"),
		),
	).not.toBeNull();
}

for (const store of ["d1", "postgres"] as const)
	describe(`historical exposure ledger on ${store}`, () => {
		beforeAll(async () => {
			if (store === "postgres") await openStore(store);
		}, 60000);
		afterAll(async () => {
			if (store === "postgres") await pglite?.close();
			pglite = undefined;
		});

		describe("append-only UNKNOWN historical exposure and human records", () => {
			it("retains null UNKNOWN across midnight/funding expiry and never mutates funding", async () => {
				const f = await setup(store);
				const before = await f.all("SELECT * FROM billing_accounts");
				await f.run(pinChanges.period);
				const rows = await historicalExposureSet(f.db, org, tedi);
				expect(rows.rows[0]!.payload.exposure).toBe("UNKNOWN");
				expect(rows.rows[0]!.payload.costMicros).toBeNull();
				expect(rows.rows[0]!.payload.originalPeriod).toBeNull();
				expect(await f.decisionCount()).toBe(0);
				expect(before[0]!.included_credits_override).toBeNull();
			});
			it("fences immutable exposure retries and changed canonical membership/custody at INSERT", async () => {
				const f = await setup(store);
				expect(
					(await recordHistoricalExposure(f.db, {
						operationId: "exposure",
						payload: { ...f.first, id: crypto.randomUUID() },
					}))!.id,
				).toBe(f.first.id);
				const root = "f".repeat(64);
				for (const payload of [
					{ ...f.first, requestHash: "c".repeat(64) },
					{ ...f.first, rootObjectId: root, objectId: root },
				])
					expect(
						await recordHistoricalExposure(f.db, {
							operationId: "exposure",
							payload,
						}),
					).toBeNull();
				await f.run(pinChanges.member);
				expect(
					await recordHistoricalExposure(f.db, {
						operationId: "exposure",
						payload: f.first,
					}),
				).toBeNull();
				for (const mutation of [
					"UPDATE organization_members SET role='viewer'",
					"UPDATE organization_members SET user_id='foreign'",
					"UPDATE tedis SET isolate_agent_id='renamed'",
				]) {
					const g = await setup(store);
					await g.run(mutation);
					expect(
						await recordHistoricalExposure(g.db, {
							operationId: "new",
							payload: await g.exposure("new", 2),
						}),
					).toBeNull();
				}
			});
			it("atomically pins complete recorded set, revision, physical name and funding", async () => {
				for (const mutation of [
					"exposure",
					"revision",
					"custody",
					"period",
					"funding",
					"member",
				] as const) {
					const f = await setup(store),
						{ p, set } = await f.decision();
					if (mutation === "exposure")
						await recordHistoricalExposure(f.db, {
							operationId: "second",
							payload: await f.exposure("second", 2),
						});
					else if (mutation === "revision") {
						const other = await f.decision("other");
						expect(
							await recordHistoricalDecision(
								f.db,
								other.p,
								"canonical",
								other.set,
							),
						).not.toBeNull();
					} else await f.run(pinChanges[mutation]);
					expect(
						await recordHistoricalDecision(
							f.db,
							p,
							mutation === "custody" ? "changed" : "canonical",
							set,
						),
					).toBeNull();
				}
			});
			it("serializes racing revisions and exact retries cannot renew expired/revoked records", async () => {
				const f = await setup(store),
					a = await f.decision("a"),
					b = await f.decision("b");
				const results = await Promise.all([
					recordHistoricalDecision(f.db, a.p, "canonical", a.set),
					recordHistoricalDecision(f.db, b.p, "canonical", b.set),
				]);
				expect(results.filter(Boolean)).toHaveLength(1);
				const original = results.find(Boolean)!;
				if (original.payload.authority !== "records_only")
					throw new Error("Expected a records-only decision");
				const rev = await recordsOnlyRevocation(original.id, "revoke");
				expect(
					await recordHistoricalDecision(f.db, rev, "canonical", a.set),
				).not.toBeNull();
				await f.run(pinChanges.period);
				expect(
					(await recordHistoricalDecision(
						f.db,
						original.payload,
						"canonical",
						a.set,
					))!.payload,
				).toEqual(original.payload);
				expect(
					await recordHistoricalDecision(
						f.db,
						{ ...original.payload, requestHash: "f".repeat(64) },
						"canonical",
						a.set,
					),
				).toBeNull();
				expect(await f.decisionCount()).toBe(2);
			});
			it("refuses new expired decisions using database time even with an old app timestamp", async () => {
				const f = await setup(store),
					{ p, set } = await f.decision();
				if (!("expiresAt" in p.input)) throw Error();
				p.recordedAt = iso(-2000);
				p.input.expiresAt = iso(-1000);
				expect(
					await recordHistoricalDecision(f.db, p, "canonical", set),
				).toBeNull();
			});
			it("uses canonical root SQL custody while retaining a distinct selected leaf and independent epoch", async () => {
				const f = await setup(store);
				const hop = {
					className: "Researcher",
					name: "original",
					identityVersion: "path-v2" as const,
					identityName: "original-identity",
					objectId: "d".repeat(64),
					registryHash: "e".repeat(64),
					parentGeneration: 1,
				};
				const leaf = HistoricalExposureSchema.parse({
					...(await f.exposure("leaf")),
					objectId: hop.objectId,
					objectName: hop.identityName,
					className: hop.className,
					targetPath: [hop],
					generation: 100,
					snapshotId: "f".repeat(64),
				});
				const row = await recordHistoricalExposure(f.db, {
					operationId: "leaf",
					payload: leaf,
				});
				expect(row).toMatchObject({
					objectName: "canonical",
					objectId: hop.objectId,
					payload: leaf,
				});
				const { p, set } = await f.decision();
				expect(
					await recordHistoricalDecision(f.db, p, "canonical", set),
				).not.toBeNull();
				expect(set.rows).toHaveLength(2);
				await f.run("DELETE FROM billing_historical_decisions");
				await f.run(
					"DELETE FROM billing_historical_exposures WHERE object_id=?",
					"a".repeat(64),
				);
				const onlyLeaf = await f.decision("only-leaf");
				expect(
					await recordHistoricalDecision(
						f.db,
						onlyLeaf.p,
						"canonical",
						onlyLeaf.set,
					),
				).toBeNull();
			});
			it("requires the permitted root generation to exceed every audited root epoch", async () => {
				const f = await setup(store),
					{ p, set } = await f.decision();
				if (!("permittedGeneration" in p.input)) throw Error();
				p.input.permittedGeneration = f.first.generation;
				expect(
					await recordHistoricalDecision(f.db, p, "canonical", set),
				).toBeNull();
				expect(await f.decisionCount()).toBe(0);
			});
			it("fences changed selected proof and payload even when row count/id/request hash remain unchanged", async () => {
				for (const column of [
					"payload",
					"object_id",
					"generation",
					"snapshot_id",
					"source_hash",
				]) {
					const f = await setup(store),
						{ p, set } = await f.decision();
					await f.run(
						`UPDATE billing_historical_exposures SET ${column}=?`,
						column === "payload"
							? JSON.stringify({ ...f.first, rootObjectName: "forged" })
							: column === "generation"
								? 2
								: "f".repeat(64),
					);
					expect(
						await recordHistoricalDecision(f.db, p, "canonical", set),
					).toBeNull();
					expect(await f.decisionCount()).toBe(0);
				}
			});
		});

		describe("explicit finite permission events", () => {
			it("preserves old root UNKNOWN and funds while granting a distinct prepared root without precreating leaves", async () => {
				const f = await finiteFixture(store);
				const old = await f.all("SELECT * FROM billing_historical_exposures");
				const funds = await f.all("SELECT * FROM billing_accounts");
				writes = 0;
				const row = await recordFiniteExecutionAuthorization(f.db, f.grant);
				expect(row?.payload).toEqual(f.grant);
				// The fenced append is one conditional statement: one write round trip.
				expect(writes).toBe(1);
				expect(
					await f.all("SELECT * FROM billing_historical_exposures"),
				).toEqual(old);
				expect(await f.all("SELECT * FROM billing_accounts")).toEqual(funds);
				expect(await f.eligible()).toBe(1);
				expect(
					await f.eligible(f.grant, {
						...f.origin,
						objectId: "e".repeat(64),
						className: "ConversationFacet",
						generation: 1,
					}),
				).toBe(1);
				for (const patch of [
					{ rootGeneration: 7 },
					{ rootObjectId: "e".repeat(64) },
					{ className: "Researcher" },
					{ generation: 9 },
					{ settlementMode: "external" },
					{ sendBefore: iso(61000) },
				])
					expect(await f.eligible(f.grant, { ...f.origin, ...patch })).toBe(0);
			});
			const appendChanges: Record<string, string> = {
				...pinChanges,
				operation:
					"UPDATE billing_historical_exposures SET operation_id='changed'",
				selected: "UPDATE billing_historical_exposures SET object_id='changed'",
			};
			for (const mutation of [
				...Object.keys(appendChanges),
				"payload",
				"append",
			])
				it(`denies atomic append after ${mutation} changes`, async () => {
					const f = await finiteFixture(store);
					if (mutation === "payload")
						await f.run(
							"UPDATE billing_historical_exposures SET payload=?",
							JSON.stringify({ ...f.first, observedBy: "tampered" }),
						);
					else if (mutation === "append") {
						await f.run("UPDATE tedis SET isolate_agent_id='canonical'");
						await recordHistoricalExposure(f.db, {
							operationId: "extra",
							payload: await f.exposure("extra", 2),
						});
						await f.run("UPDATE tedis SET isolate_agent_id='fresh'");
					} else await f.run(appendChanges[mutation]!);
					expect(
						await recordFiniteExecutionAuthorization(f.db, f.grant),
					).toBeNull();
					expect(await f.decisionCount()).toBe(0);
				});
			it("only one concurrent revision wins and newer grants invalidate old eligibility", async () => {
				const f = await finiteFixture(store);
				const second = await nextGrant(f.grant, "second", 0);
				const results = await Promise.all([
					recordFiniteExecutionAuthorization(f.db, f.grant),
					recordFiniteExecutionAuthorization(f.db, second),
				]);
				expect(results.filter(Boolean)).toHaveLength(1);
				const winning = results.find(Boolean)!.payload;
				expect(winning.authority).toBe("finite_execution_permit");
				const next = await nextGrant(f.grant, "next", 1);
				expect(
					await recordFiniteExecutionAuthorization(f.db, next),
				).not.toBeNull();
				expect(await f.eligible(f.grant)).toBe(0);
				expect(await f.eligible(next)).toBe(1);
			});
			it("revocation denies eligibility and exact retry never reactivates or renews", async () => {
				const f = await finiteFixture(store);
				await recordFiniteExecutionAuthorization(f.db, f.grant);
				const event = await finiteRevocation(f.grant, "revoke-finite");
				expect(
					await recordFiniteExecutionRevocation(f.db, event),
				).not.toBeNull();
				expect(await f.eligible()).toBe(0);
				const retry = await recordFiniteExecutionAuthorization(f.db, {
					...f.grant,
					id: crypto.randomUUID(),
					recordedAt: iso(1000),
				});
				expect(retry?.payload).toEqual(f.grant);
				expect(await f.eligible()).toBe(0);
				expect(
					(
						await recordFiniteExecutionRevocation(f.db, {
							...event,
							id: crypto.randomUUID(),
						})
					)?.payload,
				).toEqual(event);
				expect(
					await recordFiniteExecutionAuthorization(f.db, {
						...f.grant,
						requestHash: "e".repeat(64),
					}),
				).toBeNull();
			});
			it("stored payload tampering, even with an unchanged request digest, cannot become eligibility or retry evidence", async () => {
				const f = await finiteFixture(store);
				await recordFiniteExecutionAuthorization(f.db, f.grant);
				const corrupted = {
					...f.grant,
					input: { ...f.grant.input, maxSendDurationSeconds: 600 },
				};
				await f.run(
					"UPDATE billing_historical_decisions SET payload=?",
					JSON.stringify(corrupted),
				);
				for (const grant of [f.grant, corrupted]) {
					expect(await f.eligible(grant)).toBe(0);
					expect(
						await readFiniteExecutionAuthorizationForHuman(f.db, grant),
					).toBeNull();
				}
			});
			it("current original human membership is required by eligibility even after successful recording", async () => {
				const f = await finiteFixture(store);
				await recordFiniteExecutionAuthorization(f.db, f.grant);
				await f.run(pinChanges.member);
				expect(await f.eligible()).toBe(0);
				expect(
					await readFiniteExecutionAuthorizationForHuman(f.db, f.grant),
				).toBeNull();
			});
			it("records_only revocation cannot revoke a finite permit", async () => {
				const f = await finiteFixture(store);
				await recordFiniteExecutionAuthorization(f.db, f.grant);
				const event = await recordsOnlyRevocation(
					f.grant.id,
					"record-only-revoke",
				);
				expect(
					await recordHistoricalDecision(
						f.db,
						event,
						"fresh",
						await historicalExposureSet(f.db, org, tedi),
					),
				).toBeNull();
				expect(await f.eligible()).toBe(1);
			});
		});

		describe("immutable finite ledger scalar and payload agreement", () => {
			for (const [column, value] of [
				["revision", 99],
				["operation_id", "wrong"],
				["decision_id", "wrong"],
				["kind", "revocation"],
				["recorded_by", "wrong"],
				["recorded_user_id", plan],
				["recorded_at", "2020-01-01T00:00:00.000Z"],
			] as const)
				it(`corrupt grant ${column} cannot remain eligible or exact evidence`, async () => {
					const f = await finiteFixture(store);
					await recordFiniteExecutionAuthorization(f.db, f.grant);
					if (column === "decision_id" || column === "kind")
						await f.bypassChecks();
					await f.run(
						`UPDATE billing_historical_decisions SET ${column}=?`,
						value,
					);
					expect(await f.eligible()).toBe(0);
					expect(
						await readFiniteExecutionAuthorizationForHuman(f.db, f.grant),
					).toBeNull();
					expect(
						await recordFiniteExecutionAuthorization(f.db, f.grant),
					).toBeNull();
				});
			for (const [column, value] of [
				["revision", 99],
				["operation_id", "wrong"],
				["recorded_by", "wrong"],
				["recorded_user_id", plan],
				["recorded_at", "2020-01-01T00:00:00.000Z"],
			] as const)
				it(`corrupt revocation ${column} cannot return as an exact original event`, async () => {
					const f = await finiteFixture(store);
					await recordFiniteExecutionAuthorization(f.db, f.grant);
					const event = await finiteRevocation(f.grant, "revoke");
					expect(
						await recordFiniteExecutionRevocation(f.db, event),
					).not.toBeNull();
					await f.run(
						`UPDATE billing_historical_decisions SET ${column}=? WHERE kind='revocation'`,
						value,
					);
					expect(await recordFiniteExecutionRevocation(f.db, event)).toBeNull();
				});

			it("expired original permission remains immutable evidence and revocable, never a renewed send window", async () => {
				const f = await finiteFixture(store);
				const input = { ...f.grant.input, expiresAt: iso(-10000) };
				const expired = FiniteExecutionAuthorizationSchema.parse({
					...f.grant,
					recordedAt: iso(-20000),
					input,
					requestHash: await humanHash(input),
				});
				// Retained event issued in the past; seed its native immutable ledger row rather than fake app time on a new INSERT.
				await f.db.insert(coreTable(f.db, billingHistoricalDecisions)).values({
					id: expired.id,
					organizationId: org,
					tediId: tedi,
					revision: 1,
					kind: "decision",
					decisionId: null,
					operationId: expired.input.operationId,
					requestHash: expired.requestHash,
					payload: expired,
					recordedBy: "human",
					recordedUserId: user,
					recordedAt: expired.recordedAt,
				});
				expect(await f.eligible(expired)).toBe(0);
				expect(
					(await readFiniteExecutionAuthorizationForHuman(f.db, expired))
						?.payload,
				).toEqual(expired);
				expect(
					(
						await recordFiniteExecutionAuthorization(f.db, {
							...expired,
							id: crypto.randomUUID(),
						})
					)?.payload,
				).toEqual(expired);
				const revoke = await finiteRevocation(expired, "expired-revoke");
				expect(
					await recordFiniteExecutionRevocation(f.db, revoke),
				).not.toBeNull();
				expect(await f.eligible(expired)).toBe(0);
				await f.run(
					"UPDATE billing_accounts SET period_start=?,period_end=?",
					iso(0),
					iso(86400000),
				);
				expect(
					await readFiniteExecutionAuthorizationForHuman(f.db, expired),
				).toBeNull();
				expect(await f.eligible(expired)).toBe(0);
			});

			it.each([
				["revision", "grant"],
				["authority", "grant"],
				["authority", "revocation"],
				["kind", "revocation"],
				["decision_id", "revocation"],
				["organization_id", "grant"],
				["tedi_id", "grant"],
				["organization_id", "revocation"],
				["tedi_id", "revocation"],
			])(
				"finite history %s %s drift cannot revive an old permit or redefine append CAS",
				async (column, source) => {
					const f = await finiteFixture(store);
					expect(
						await recordFiniteExecutionAuthorization(f.db, f.grant),
					).not.toBeNull();
					const next = await nextGrant(f.grant, "newer", 1);
					const revoke = await finiteRevocation(f.grant, "revoke-new");
					if (source === "grant")
						expect(
							await recordFiniteExecutionAuthorization(f.db, next),
						).not.toBeNull();
					else
						expect(
							await recordFiniteExecutionRevocation(f.db, revoke),
						).not.toBeNull();
					expect(await f.eligible()).toBe(0);
					await f.bypassChecks();
					const target = source === "grant" ? next.id : revoke.id;
					const value =
						column === "revision"
							? 0
							: column === "kind"
								? "decision"
								: crypto.randomUUID();
					if (column === "authority") await f.setAuthority(target);
					else
						await f.run(
							`UPDATE billing_historical_decisions SET ${column}=? WHERE id=?`,
							value,
							target,
						);
					expect(await f.eligible()).toBe(0);
					const revision = column === "revision" ? 1 : 2;
					expect(
						await recordFiniteExecutionAuthorization(
							f.db,
							await nextGrant(f.grant, "after-corruption", revision),
						),
					).toBeNull();
					expect(
						await recordFiniteExecutionRevocation(
							f.db,
							await finiteRevocation(
								f.grant,
								"after-corruption-revoke",
								revision,
							),
						),
					).toBeNull();
					expect(await f.decisionCount()).toBe(2);
				},
			);
		});

		describe("audited sticky native origin selection", () => {
			it("accepts only the fully verified original ROOT and denies a new canonical ROOT", async () => {
				const f = await verifiedNativeFixture(store);
				expect(await f.allowed()).toBe(1);
				await f.run("UPDATE tedis SET isolate_agent_id='replacement'");
				const origin = ProviderExecutionOriginSchema.parse({
					...f.origin,
					root: { ...f.origin.root, objectName: "replacement" },
					selected: { ...f.origin.selected, identityName: "replacement" },
				});
				expect(await f.allowed(origin)).toBe(0);
			});
			it.each([
				"request_hash",
				"object_name",
				"observed_by",
				"organization_id",
				"tedi_id",
			])(
				"denies %s exposure projection drift before and after preparation",
				async (column) => {
					const f = await verifiedNativeFixture(store);
					const prepared = await f.predicate();
					await f.run(
						`UPDATE billing_historical_exposures SET ${column}='drift'`,
					);
					expect(await allowedBy(f.db, prepared)).toBe(0);
					expect(await f.allowed()).toBe(0);
				},
			);
			it("does not treat an audited leaf as a ROOT selection fact", async () => {
				const f = await verifiedNativeFixture(store);
				const e = HistoricalExposureSchema.parse({
					...f.first,
					objectId: "b".repeat(64),
					objectName: "leaf",
					className: "ConversationFacet",
					targetPath: [leafHop("leaf", "b".repeat(64))],
				});
				e.requestHash = await auditedExposureHash(e, "exposure");
				await f.run(
					"UPDATE billing_historical_exposures SET payload=?,object_id=?,request_hash=?",
					JSON.stringify(e),
					e.objectId,
					e.requestHash,
				);
				expect(await f.allowed()).toBe(1);
			});
			it.each(["malformed", "forged-hash", "wrong-class"])(
				"unaudited %s exposure cannot authorize even the original root",
				async (change) => {
					const f = await verifiedNativeFixture(store);
					if (change === "malformed")
						await f.run("UPDATE billing_historical_exposures SET payload='{}'");
					else {
						const e = {
							...f.first,
							...(change === "forged-hash"
								? { requestHash: "f".repeat(64) }
								: { className: "ConversationFacet" }),
						};
						await f.run(
							"UPDATE billing_historical_exposures SET payload=?,request_hash=?",
							JSON.stringify(e),
							e.requestHash,
						);
					}
					expect(await f.allowed()).toBe(0);
				},
			);
			it("multiple audited ROOT and leaf exposure facts retain grant and revocation eligibility", async () => {
				const f = await verifiedNativeFixture(store, true);
				if (!("grant" in f)) throw new Error("Missing grant");
				const baseGrant = FiniteExecutionAuthorizationSchema.parse(f.grant);
				for (let i = 0; i < 3; i++) {
					const leaf = i > 0;
					const objectId = String(i + 5).repeat(64);
					const e = HistoricalExposureSchema.parse({
						...f.first,
						id: crypto.randomUUID(),
						objectId: leaf ? objectId : f.first.rootObjectId,
						targetPath: leaf ? [leafHop("leaf" + i, objectId)] : [],
						objectName: leaf ? "leaf" + i : "canonical",
						className: leaf ? "ConversationFacet" : "AgentTediDO",
						generation: i + 2,
					});
					const operationId = "extra-" + i;
					e.requestHash = await auditedExposureHash(e, operationId);
					await f.db
						.insert(coreTable(f.db, billingHistoricalExposures))
						.values({
							id: e.id,
							organizationId: org,
							tediId: tedi,
							objectId: e.objectId,
							objectName: e.rootObjectName,
							generation: e.generation,
							snapshotId: e.snapshotId,
							sourceHash: e.sourceHash,
							operationId,
							requestHash: e.requestHash,
							exposure: "UNKNOWN",
							payload: e,
							observedBy: e.observedBy,
							observedUserId: e.observedUserId,
							observedAt: e.observedAt,
						});
				}
				const set = await historicalExposureSet(f.db, org, tedi);
				const input = { ...baseGrant.input, exposureSetHash: set.hash };
				const grant = FiniteExecutionAuthorizationSchema.parse({
					...baseGrant,
					input,
					requestHash: await humanHash(input),
					exposures: set.rows.map((r) => r.payload),
					exposureOperations: set.rows.map((r) => ({
						id: r.id,
						operationId: r.operationId,
					})),
				});
				expect(
					await recordFiniteExecutionAuthorization(f.db, grant),
				).not.toBeNull();
				const p = await f.predicate(f.origin, grant);
				expect(await allowedBy(f.db, p)).toBe(1);
				expect(
					await recordFiniteExecutionRevocation(
						f.db,
						await finiteRevocation(grant, "multi-revoke"),
					),
				).not.toBeNull();
				expect(await allowedBy(f.db, p)).toBe(0);
			});
		});

		describe("actual finite provider SQL admission and immutable retries", () => {
			it.each(["managed", "external", "disabled"] as const)(
				"admits %s and prevents window or reservation renewal",
				async (mode) => {
					const f = await finiteProviderFixture(store, mode);
					await f.insert();
					expect(await f.guarded()).not.toBeNull();
					const stored = await findProviderExecutionAdmission(
						f.db,
						org,
						"finite-provider",
					);
					expect(stored?.authorizedAt).toBe(f.prepared.execution.authorizedAt);
					expect(
						stored?.policy && "authorizationId" in stored.policy
							? stored.policy.authorizationId
							: undefined,
					).toBe(f.grant.id);
				},
			);
			it.each([...Object.keys(pinChanges), "revocation"])(
				"denies a %s change before admission and on retry without extra writes",
				async (change) => {
					const before = await finiteProviderFixture(store);
					await changeFiniteProvider(before, change);
					await before.insert().catch(() => null);
					expect(await before.attempts()).toBe(0);
					const retry = await finiteProviderFixture(store);
					await retry.insert();
					expect(await retry.guarded()).not.toBeNull();
					await changeFiniteProvider(retry, change);
					expect(await retry.guarded()).toBeNull();
					await retry.insert().catch(() => null);
					expect(await retry.attempts()).toBe(1);
				},
			);
			it("guarded retry cannot replace its original provider, origin or deadline", async () => {
				const f = await finiteProviderFixture(store);
				await f.insert();
				const [original] = await f.all(
					"SELECT * FROM provider_execution_attempts",
				);
				for (const column of [
					"provider",
					"request_model",
					"send_before",
					"origin_hash",
					"policy_hash",
					"authorized_at",
					"billing_reservation_id",
				]) {
					const update = `UPDATE provider_execution_attempts SET ${column}=?`;
					await f.run(update, "changed");
					expect(await f.guarded()).toBeNull();
					await f.run(update, original![column]);
				}
				expect(await f.guarded()).not.toBeNull();
			});
			it("SQL policy single binding preserves quoted custody and does not interpolate request text", async () => {
				const f = await verifiedNativeFixture(store);
				await f.run("DELETE FROM billing_historical_exposures");
				const name = "canonical' OR 1=1 --";
				await f.run("UPDATE tedis SET isolate_agent_id=?", name);
				const origin = ProviderExecutionOriginSchema.parse({
					...f.origin,
					root: { ...f.origin.root, objectName: name },
					selected: { ...f.origin.selected, identityName: name },
				});
				const p = await prepareProviderExecutionAdmission(
					f.db,
					{
						...identity,
						id: "quoted",
						organizationId: org,
						tediId: tedi,
						source: "kernel",
						idempotencyKey: "quoted",
						settlementMode: "external",
						authorizedAt: iso(0),
						sendBefore: iso(30000),
						deploymentScope: providerDeploymentScope(identity),
					},
					origin,
				);
				await buildProviderExecutionInsertStatement(f.db, p.execution, p.guard);
				expect(
					await findProviderExecutionAdmission(f.db, org, "quoted", p.guard),
				).not.toBeNull();
				await f.run("UPDATE tedis SET isolate_agent_id=?", "other");
				expect(
					await findProviderExecutionAdmission(f.db, org, "quoted", p.guard),
				).toBeNull();
			});
		});
	});
