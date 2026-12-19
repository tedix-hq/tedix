import { DatabaseSync } from "node:sqlite";
import { call } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import { auditEvents } from "@tedix/db/schema/audit-events";
import { tedis } from "@tedix/db/schema/tedis";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, onTestFinished, test, vi } from "vite-plus/test";
import { apiKeyContext, userContext } from "../../test-context";
import {
	decommissionTediProcedure,
	orchestrateTediDecommission,
} from "./decommission";

const tediId = "11111111-2222-4333-8444-555555555555";
const orgId = "org-1";
const slug = "echo";
const hardPurge = { hardPurge: true, confirmSlug: slug };

type DecommissionArgs = Parameters<typeof orchestrateTediDecommission>[0];
type DecommissionDeps = DecommissionArgs["deps"];
type DecommissionAudit = Parameters<DecommissionDeps["emitAudit"]>[0];

function setup() {
	const deps = {
		decommission: vi.fn<DecommissionDeps["decommission"]>(async () => true),
		stopSchedules: vi.fn<DecommissionDeps["stopSchedules"]>(async () => ({
			attempted: true,
			ok: true,
			canceledScheduleIds: ["sched-1"],
		})),
		purgeExternalIdentity: vi.fn<DecommissionDeps["purgeExternalIdentity"]>(
			async () => [{ step: "descope_identity_delete", ok: true }],
		),
		purgeAgentMemoryProfile: vi.fn<DecommissionDeps["purgeAgentMemoryProfile"]>(
			async () => ({ step: "agent_memory_profile_delete", ok: true }),
		),
		deleteRow: vi.fn<DecommissionDeps["deleteRow"]>(async () => {}),
		emitAudit: vi.fn<DecommissionDeps["emitAudit"]>(),
	};
	return {
		deps,
		run: (input: DecommissionArgs["input"] = {}) =>
			orchestrateTediDecommission({ tediId, orgId, slug, input, deps }),
		expectAudit: (audit: Partial<DecommissionAudit>) => {
			expect(deps.emitAudit).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining(audit),
			);
		},
	};
}

describe("tedis.decommission authorization", () => {
	test.each([
		["org user", userContext({ roles: ["owner"] })],
		["tenant API key", apiKeyContext({ scopes: ["apps:delete"] })],
	])("denies an %s without platform authority", async (_, context) => {
		await expect(
			call(decommissionTediProcedure, { tediId }, { context }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	test("a delegated service binding stays tenant-scoped; a platform key can decommission across tenants", async () => {
		const sqlite = new DatabaseSync(":memory:");
		onTestFinished(() => sqlite.close());
		sqlite.exec("PRAGMA foreign_keys=OFF");
		sqlite.exec(schemaDdl(tedis, auditEvents));
		const db = createDbClient(createD1Facade(sqlite));
		await db.insert(tedis).values({
			id: tediId,
			organizationId: orgId,
			name: "Echo",
			slug,
			status: "active",
		});
		const organizationId = "other-org";
		const input = { tediId, stopSchedules: false };
		const service = {
			...userContext({
				db,
				organizationId,
				headers: {
					"X-Service-Binding": "true",
					"X-Tedix-Tedi-Id": "caller-tedi",
					"X-Tedix-Mcp-Tool-Id": "decommission",
				},
			}),
			user: undefined,
			authType: "service-binding" as const,
		};

		await expect(
			call(decommissionTediProcedure, input, { context: service }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(await getTediById(db, tediId)).toMatchObject({ status: "active" });

		const platform = apiKeyContext({
			db,
			organizationId,
			scopes: ["platform:admin"],
		});
		await call(decommissionTediProcedure, input, { context: platform });
		expect(await getTediById(db, tediId)).toMatchObject({
			status: "paused",
			runtimeState: "archived",
		});
	});
});

describe("tedi decommission and hard purge", () => {
	test.each([{ confirmSlug: "wrong" }, {}])(
		"rejects a hard purge before side effects with confirmation %j",
		async (confirmation) => {
			const { deps, run } = setup();
			await expect(
				run({ hardPurge: true, ...confirmation }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			for (const dependency of Object.values(deps)) {
				expect(dependency).not.toHaveBeenCalled();
			}
		},
	);

	test("decommissions and cancels schedules without purging by default", async () => {
		const { deps, run } = setup();
		expect(await run()).toMatchObject({
			decommissioned: true,
			purged: false,
			schedulesStopped: { canceledScheduleIds: ["sched-1"] },
			residualManualSteps: [],
		});
		expect(deps.purgeExternalIdentity).not.toHaveBeenCalled();
		expect(deps.purgeAgentMemoryProfile).not.toHaveBeenCalled();
		expect(deps.deleteRow).not.toHaveBeenCalled();
	});

	test("leaves schedules alone when cancellation is disabled", async () => {
		const { deps, run } = setup();
		await run({ stopSchedules: false });
		expect(deps.stopSchedules).not.toHaveBeenCalled();
	});

	test("reports a schedule cancellation failure without undoing decommission", async () => {
		const { deps, run } = setup();
		deps.stopSchedules.mockResolvedValueOnce({
			attempted: true,
			ok: false,
			detail: "runtime timeout",
		});
		expect(await run()).toMatchObject({
			decommissioned: true,
			schedulesStopped: { ok: false, detail: "runtime timeout" },
		});
	});

	test("purges the tedi and audits the cleanup and operator handoff", async () => {
		const { deps, run, expectAudit } = setup();
		const result = await run(hardPurge);

		expect(deps.purgeExternalIdentity).toHaveBeenCalledBefore(deps.deleteRow);
		expect(deps.purgeAgentMemoryProfile).toHaveBeenCalledBefore(deps.deleteRow);
		expect(result.purged).toBe(true);
		expect(result.residualManualSteps.map(({ step }) => step)).toEqual([
			expect.stringContaining("TEDI_STORAGE"),
			expect.stringContaining(`UUID ${tediId}`),
		]);
		const storageStep = result.residualManualSteps[0]?.step;
		// These are the runtime's storage namespaces; the wrong prefix leaves data behind.
		for (const prefix of [
			`${tediId}/objects/`,
			`${tediId}/tedi_shell_workspace/`,
			`${tediId}/harness/runs/`,
			`${tediId}/artifacts/turn_summary/`,
			`tedis/${tediId}/browser-`,
			`orgs/<orgId>/tedis/${tediId}/browser-`,
		]) {
			expect(storageStep).toContain(prefix);
		}
		expect(storageStep).not.toContain(`tedis/${tediId}/*`);
		expectAudit({ status: "completed", result });
	});

	test("names the exact tenant profile for manual cleanup after a memory deletion failure", async () => {
		const { deps, run } = setup();
		deps.purgeAgentMemoryProfile.mockResolvedValueOnce({
			step: "agent_memory_profile_delete",
			ok: false,
			detail: "runtime unavailable",
		});
		const { purged, residualManualSteps } = await run(hardPurge);
		expect(purged).toBe(true);
		expect(residualManualSteps).toContainEqual(
			expect.objectContaining({
				step: expect.stringContaining(`org-${orgId}-tedi-${tediId}`),
			}),
		);
	});

	test("stops a hard purge and audits the failure if decommission writes no row", async () => {
		const { deps, run, expectAudit } = setup();
		deps.decommission.mockResolvedValueOnce(false);
		await expect(run(hardPurge)).rejects.toThrow(/Failed to decommission tedi/);
		expect(deps.stopSchedules).not.toHaveBeenCalled();
		expect(deps.deleteRow).not.toHaveBeenCalled();
		expectAudit({ status: "failed", failedStage: "decommission" });
	});

	test("retains the row for retry if external identity cleanup fails", async () => {
		const { deps, run, expectAudit } = setup();
		deps.purgeExternalIdentity.mockResolvedValueOnce([
			{
				step: "descope_identity_delete",
				ok: false,
				detail: "Descope unavailable",
			},
		]);
		await expect(run(hardPurge)).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
		expect(deps.deleteRow).not.toHaveBeenCalled();
		expect(deps.purgeAgentMemoryProfile).not.toHaveBeenCalled();
		expectAudit({ status: "failed", failedStage: "purge_external_identity" });
	});

	test("audits completed teardown stages if deleting the row throws", async () => {
		const { deps, run, expectAudit } = setup();
		deps.deleteRow.mockRejectedValueOnce(new Error("delete connection lost"));
		await expect(run(hardPurge)).rejects.toThrow("delete connection lost");
		expectAudit({
			status: "failed",
			failedStage: "d1_delete",
			error: "delete connection lost",
			result: expect.objectContaining({
				decommissioned: true,
				purged: false,
				programmaticCleanups: expect.arrayContaining([
					expect.objectContaining({
						step: "descope_identity_delete",
						ok: true,
					}),
				]),
			}),
		});
	});
});
