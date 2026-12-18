import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { createDbClient, type DbClient } from "@tedix/db/client";
import { createWorkItem } from "@tedix/db/queries/work-items/work-item-create";
import { workItems } from "@tedix/db/schema/work-items";
import { eq } from "drizzle-orm";
import {
	findWorkItemsBlockedBy,
	queryWorkItemBlockers,
} from "@tedix/db/queries/work-items/relations";
import { describe, expect, it } from "vite-plus/test";
import { userContext } from "../../test-context";
import { createHomePlanDependencyRelations } from "../kernel-runtime/home-plan-relations";
import { isTerminalBlockerStatus } from "./runtime-shared";
import { buildModelHomePlan } from "./plan-dispatch";
import {
	KernelRouteDecisionSchema,
	normalizeRouteDecisionCandidate,
	type KernelRouteDecision,
} from "./route-schema";

function realDb(): DbClient {
	return createDbClient(
		createD1Facade(createMigratedSqlite({ foreignKeys: false })),
	);
}

const ORG = "org-1";
const NOW = "2026-06-25T00:00:00.000Z";

const roster = [
	{ id: "tedi-cto", name: "CTO", slug: "cto" },
	{ id: "tedi-cpo", name: "CPO", slug: "cpo" },
];

function buildPlan(
	dependencies: NonNullable<KernelRouteDecision["plan"]>["dependencies"],
) {
	const route = KernelRouteDecisionSchema.parse(
		normalizeRouteDecisionCandidate({
			routeKind: "propose_tedi_plan",
			confidence: 0.9,
			risk: "medium",
			rationale: "CTO provisions the database before CPO runs the migration",
			plan: {
				assignments: [
					{ ownerTediId: "tedi-cto", objective: "Provision the database." },
					{ ownerTediId: "tedi-cpo", objective: "Run the migration." },
				],
				dependencies,
			},
		}),
	);
	const plan = buildModelHomePlan({
		route,
		roster,
		runId: "plan",
		createdAt: NOW,
	});
	if (!plan) throw new Error("Expected a Home plan");
	return plan;
}

async function gateDefers(db: DbClient, workItemId: string): Promise<boolean> {
	const blockers = await queryWorkItemBlockers(db, workItemId, ORG);
	return blockers.some((b) => !isTerminalBlockerStatus(b.disposition));
}

async function persistPlan(db: DbClient, plan: ReturnType<typeof buildPlan>) {
	const ownerToWorkItemId = new Map<string, string>();
	for (const owner of roster) {
		const id = `wi-${owner.id}`;
		await createWorkItem(db, {
			id,
			orgId: ORG,
			title: owner.name,
			workClass: "maintenance",
			// Fixture-clock-relative (NOW+7d): validated against createdAt, never
			// the wall clock — see work-items-selection.test.ts T_BASE note.
			purposeExceptionExpiresAt: new Date(
				Date.parse(NOW) + 7 * 24 * 60 * 60 * 1000,
			).toISOString(),
			sourceIntentId: id,
			createdAt: NOW,
		});
		await db
			.update(workItems)
			.set({ disposition: "accepted" })
			.where(eq(workItems.id, id));
		ownerToWorkItemId.set(owner.id, id);
	}
	await createHomePlanDependencyRelations(userContext({ db }), {
		plan,
		ownerToWorkItemId,
		organizationId: ORG,
		homePlanId: plan.id,
		createdAt: NOW,
	});
}

describe("Home plan dependencies", () => {
	it("stores the blocker in the planned direction and releases its dependent on completion", async () => {
		const db = realDb();
		const plan = buildPlan([
			{ fromOwner: "tedi-cto", toOwner: "tedi-cto", reason: "self-edge" },
			{
				fromOwner: "tedi-cto",
				toOwner: "tedi-cpo",
				reason: "DB before migration",
			},
			{ fromOwner: "tedi-cto", toOwner: "tedi-cpo", reason: "duplicate" },
		]);
		expect(plan.dependencies).toHaveLength(1);
		await persistPlan(db, plan);
		// Direction: CTO (blocker) blocks CPO (dependent).
		const blockers = await queryWorkItemBlockers(db, "wi-tedi-cpo", ORG);
		expect(blockers.map((b) => b.id)).toEqual(["wi-tedi-cto"]);
		expect(blockers[0]!.disposition).toBe("accepted");
		// Inverse read: CTO's dependents include CPO.
		const dependents = await findWorkItemsBlockedBy(db, "wi-tedi-cto", ORG);
		expect(dependents.map((d) => d.id)).toEqual(["wi-tedi-cpo"]);
		// The blocker itself has no blocker.
		expect(await queryWorkItemBlockers(db, "wi-tedi-cto", ORG)).toEqual([]);

		expect(await gateDefers(db, "wi-tedi-cpo")).toBe(true);
		expect(await gateDefers(db, "wi-tedi-cto")).toBe(false);

		// Complete the blocker → the unblock watcher surfaces the dependent and the
		// gate now clears it for dispatch.
		await db
			.update(workItems)
			.set({ disposition: "completed" })
			.where(eq(workItems.id, "wi-tedi-cto"));
		const surfaced = await findWorkItemsBlockedBy(db, "wi-tedi-cto", ORG);
		expect(surfaced.map((d) => d.id)).toEqual(["wi-tedi-cpo"]);
		expect(await gateDefers(db, "wi-tedi-cpo")).toBe(false);
	});

	it("breaks a cycle without reversing the first blocker", async () => {
		const db = realDb();
		const plan = buildPlan([
			{ fromOwner: "tedi-cto", toOwner: "tedi-cpo", reason: "forward" },
			{ fromOwner: "tedi-cpo", toOwner: "tedi-cto", reason: "back edge" },
		]);
		expect(plan.dependencies).toHaveLength(1);
		await persistPlan(db, plan);
		expect(await queryWorkItemBlockers(db, "wi-tedi-cto", ORG)).toEqual([]);
		expect(
			(await queryWorkItemBlockers(db, "wi-tedi-cpo", ORG)).map((b) => b.id),
		).toEqual(["wi-tedi-cto"]);
	});

	it("drops dependencies on owners outside the plan", () => {
		expect(
			buildPlan([
				{ fromOwner: "tedi-cto", toOwner: "tedi-ghost", reason: "off-roster" },
				{ fromOwner: "tedi-ghost", toOwner: "tedi-cpo", reason: "off-roster" },
			]).dependencies,
		).toEqual([]);
	});
});
