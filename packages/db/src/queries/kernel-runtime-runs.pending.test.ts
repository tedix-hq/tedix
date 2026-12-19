import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { kernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import { organizations } from "../schema/organizations";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	listKernelRuntimeRuns,
	listPendingDelegationRuns,
} from "./kernel-run-reads";
import { readLatestRunAwaitingDelegationApproval } from "./kernel-run-lookups";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await db
		.insert(coreTable(db, organizations))
		.values(
			["org-fixture", "other-org", "org-other"].map((id) => ({
				id,
				name: id,
				slug: id,
			})),
		);
	const row = (
		id: string,
		overrides: Partial<typeof kernelRuntimeRuns.$inferInsert> = {},
	) => ({
		id,
		organizationId: "org-fixture",
		conversationId: "home:main",
		status: "requires_approval" as const,
		createdAt: "2026-10-21T18:00:00.000Z",
		updatedAt: "2026-10-21T18:00:00.000Z",
		...overrides,
	});
	const target = {
		organizationId: "org-fixture",
		conversationId: "home:main",
		excludeRunId: "current",
	};
	return { db, engine, row, target };
}

it.each([
	["created", ["a", "d", "c", "b"]],
	["updated", ["b", "d", "c", "a"]],
	["none", ["d", "c", "b", "a"]],
] as const)(
	"orders offset run pages by %s with a descending ID tie-breaker",
	async (orderBy, expected) => {
		const { db, row, target } = await fixture();
		await db
			.insert(coreTable(db, kernelRuntimeRuns))
			.values([
				row("a", { createdAt: "2026-10-21T18:05:00.000Z" }),
				row("b", { updatedAt: "2026-10-21T18:05:00.000Z" }),
				row("c"),
				row("d"),
			]);
		const options = {
			organizationId: target.organizationId,
			orderBy,
			limit: 2,
		};
		const [first, second] = await Promise.all([
			listKernelRuntimeRuns(db, { ...options, offset: 0 }),
			listKernelRuntimeRuns(db, { ...options, offset: 2 }),
		]);
		expect(first.map((run) => run.id)).toEqual(expected.slice(0, 2));
		expect(second.map((run) => run.id)).toEqual(expected.slice(2));
	},
);

const delegation = {
	homeDelegation: {
		decision: { mode: "needs_approval" },
		workOrder: { targetTediId: "worker" },
	},
};

describe("conversation pending approval lookups", () => {
	it("finds parked cards behind more than five newer completed replies", async () => {
		const { db, row, target } = await fixture();
		await db.insert(coreTable(db, kernelRuntimeRuns)).values([
			row("write", { metadata: { approvalRequestId: "approval-1" } }),
			row("delegation", { metadata: delegation }),
			...Array.from({ length: 8 }, (_, index) =>
				row(`reply-${index}`, {
					status: "completed",
					updatedAt: "2026-10-21T18:05:00.000Z",
				}),
			),
		]);
		expect(
			(await readLatestRunAwaitingDelegationApproval(db, target))?.id,
		).toBe("delegation");
	});

	it("finds the requested worker behind another pending delegation", async () => {
		const { db, row, target } = await fixture();
		await db.insert(coreTable(db, kernelRuntimeRuns)).values([
			row("worker-card", { metadata: delegation }),
			row("newer-card", {
				updatedAt: "2026-10-21T18:05:00.000Z",
				metadata: {
					homeDelegation: {
						...delegation.homeDelegation,
						workOrder: { targetTediId: "other-worker" },
					},
				},
			}),
		]);
		expect(
			(
				await readLatestRunAwaitingDelegationApproval(db, {
					...target,
					targetTediId: "worker",
				})
			)?.id,
		).toBe("worker-card");
		expect(
			await readLatestRunAwaitingDelegationApproval(db, {
				...target,
				targetTediId: "missing",
			}),
		).toBeNull();
	});

	it("narrows held Home delegations to one workspace's conversations", async () => {
		const { db, engine, row } = await fixture();
		await engine.exec(`
			INSERT INTO kernel_conversations (id,organization_id,conversation_id,workspace_id,last_message_at)
			VALUES ('one','org-fixture','ws:one','space-one','2026-10-21T18:00:00.000Z'),
				('two','org-fixture','ws:two','space-two','2026-10-21T18:00:00.000Z'),
				('foreign','other-org','ws:foreign','space-one','2026-10-21T18:00:00.000Z')
		`);
		await db.insert(coreTable(db, kernelRuntimeRuns)).values([
			row("in-one", { conversationId: "ws:one", metadata: delegation }),
			row("in-two", { conversationId: "ws:two", metadata: delegation }),
			row("no-workspace", { metadata: delegation }),
			row("foreign", {
				organizationId: "other-org",
				conversationId: "ws:foreign",
				metadata: delegation,
			}),
		]);
		const held = async (workspaceId: string) =>
			(
				await listPendingDelegationRuns(db, {
					organizationId: "org-fixture",
					limit: 50,
					kind: "home_delegation",
					workspaceId,
				})
			).map((run) => run.id);
		expect(await held("space-one")).toEqual(["in-one"]);
		expect(await held("space-two")).toEqual(["in-two"]);
		expect(await held("space-none")).toEqual([]);
	});

	it("limits the global Home projection to held Home delegations", async () => {
		const { db, row } = await fixture();
		await db.insert(coreTable(db, kernelRuntimeRuns)).values([
			row("home-delegation", { metadata: delegation }),
			row("workstation", {
				metadata: { delegationWorkOrder: { kind: "workstation.attach" } },
			}),
		]);

		expect(
			(
				await listPendingDelegationRuns(db, {
					organizationId: "org-fixture",
					limit: 50,
					kind: "home_delegation",
				})
			).map((run) => run.id),
		).toEqual(["home-delegation"]);
	});

	it("filters tenant, conversation, caller run and malformed or resolved targets before limiting", async () => {
		const { db, row, target } = await fixture();
		const newer = { updatedAt: "2026-10-21T18:05:00.000Z" };
		await db.insert(coreTable(db, kernelRuntimeRuns)).values([
			row("write-a", { metadata: { approvalRequestId: "approval-a" } }),
			row("write-z", { metadata: { approvalRequestId: "approval-z" } }),
			row("delegation-a", { metadata: delegation }),
			row("delegation-z", { metadata: delegation }),
			row("other-org", {
				...newer,
				organizationId: "org-other",
				metadata: { ...delegation, approvalRequestId: "other" },
			}),
			row("other-conversation", {
				...newer,
				conversationId: "home:other",
				metadata: { ...delegation, approvalRequestId: "other" },
			}),
			row("current", {
				...newer,
				metadata: { ...delegation, approvalRequestId: "current" },
			}),
			row("invalid-write", {
				...newer,
				metadata: { approvalRequestId: 123 },
			}),
			row("empty-write", { ...newer, metadata: { approvalRequestId: "" } }),
			row("invalid-delegation", {
				...newer,
				metadata: {
					homeDelegation: {
						decision: { mode: "needs_approval" },
						workOrder: {},
					},
				},
			}),
			row("resolved-delegation", {
				...newer,
				metadata: {
					homeDelegation: {
						...delegation.homeDelegation,
						resolutionStatus: "approved",
					},
				},
			}),
			row("already-dispatched", {
				...newer,
				childRunId: "child",
				metadata: delegation,
			}),
		]);
		expect(
			(await readLatestRunAwaitingDelegationApproval(db, target))?.id,
		).toBe("delegation-z");
	});
});
