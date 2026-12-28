import { asc } from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { expect, it, onTestFinished } from "vite-plus/test";
import { organizations } from "../schema-pg/tables/access";
import { tediApprovalRequests, tedis } from "../schema-pg/tables/tedis";
import { createMigratedPostgres } from "../test/test-postgres";
import { expireStaleApprovals } from "./approvals/expire";
import { requeueStaleContinuableOwnerToolApprovals } from "./owner-tool-approvals/sweeps";

const ORG = "org-example";
const ENDPOINT = "example.purge";
const PAST = "2000-01-01T00:00:00.000Z";
const FUTURE = "2100-01-01T00:00:00.000Z";
const NOW = "2026-12-01T00:00:00.000Z";

async function fixture() {
	const store = await createMigratedPostgres();
	onTestFinished(() => store.close());
	const { db } = store;
	await db
		.insert(organizations)
		.values([ORG, "org-other"].map((id) => ({ id, name: id, slug: id })));
	await db.insert(tedis).values({
		runtimeProfileId: "fixture-runtime",
		id: "tedi-example",
		organizationId: ORG,
		name: "Example",
		slug: "example",
	});
	const add = async (
		id: string,
		{
			org = ORG,
			actionType = "custom",
			status = "pending" as "pending" | "approved" | "rejected",
			expiresAt = PAST,
			payload = {} as Record<string, JsonValue>,
		} = {},
	) => {
		await db.insert(tediApprovalRequests).values({
			id,
			tediId: "tedi-example",
			orgId: org,
			actionType,
			description: "Example",
			payload,
			status,
			createdAt: PAST,
			expiresAt,
		});
	};
	const snapshot = () =>
		db
			.select({
				id: tediApprovalRequests.id,
				status: tediApprovalRequests.status,
				resolvedBy: tediApprovalRequests.resolvedBy,
				payload: tediApprovalRequests.payload,
			})
			.from(tediApprovalRequests)
			.orderBy(asc(tediApprovalRequests.id));
	const changedSince = async (before: Awaited<ReturnType<typeof snapshot>>) =>
		(await snapshot()).filter(
			(row, i) => JSON.stringify(row) !== JSON.stringify(before[i]),
		);
	return { db, add, snapshot, changedSince };
}

it("expires overdue pending approvals for both scoped and global expiry", async () => {
	const { db, add, snapshot, changedSince } = await fixture();
	await add("local-due");
	await add("other-due", { org: "org-other" });
	await add("local-open", { expiresAt: FUTURE });
	await add("local-rejected", { status: "rejected" });

	const changed = async (
		options?: Parameters<typeof expireStaleApprovals>[1],
	) => {
		const before = await snapshot();
		await expireStaleApprovals(db, options);
		return changedSince(before);
	};

	expect(
		await changed({ organizationId: ORG, resolvedBy: "user-example" }),
	).toMatchObject([
		{ id: "local-due", status: "expired", resolvedBy: "user-example" },
	]);
	expect(await changed()).toMatchObject([
		{ id: "other-due", status: "expired" },
	]);
});

it("requeues live interrupted runs and transient failures without requeuing ineligible calls", async () => {
	const { db, add, snapshot, changedSince } = await fixture();
	const running = { status: "running", startedAt: PAST };
	const timedOut = { status: "failed", error: "the gateway timed out" };
	const toolCall = (
		id: string,
		payload: Record<string, JsonValue>,
		expiresAt = FUTURE,
	) =>
		add(id, {
			actionType: "mcp.tool_call",
			status: "approved",
			expiresAt,
			payload: {
				kind: "mcp_tool_call",
				target: { transport: "rpc", endpoint: ENDPOINT },
				args: { dryRun: false },
				...payload,
			},
		});
	await toolCall("interrupted", { execution: running, consumedAt: PAST });
	await toolCall("timeout", {
		execution: timedOut,
		consumedAt: PAST,
		transientRetries: 2,
	});
	await toolCall("expired", { execution: running }, NOW);
	await toolCall("dismissed", { execution: { ...running, dismissedAt: PAST } });
	await toolCall("refused", {
		execution: { status: "failed", error: "FORBIDDEN" },
	});
	await toolCall("wrong-transport", {
		execution: running,
		target: { transport: "mcp", endpoint: ENDPOINT },
	});

	const before = await snapshot();
	const requeue = () =>
		requeueStaleContinuableOwnerToolApprovals(db, {
			now: NOW,
			staleBefore: NOW,
			endpoints: [ENDPOINT],
		});
	await requeue();

	const changed = await changedSince(before);
	expect(
		changed.map(({ id, payload }) => {
			const { execution, consumedAt, transientRetries } = payload as {
				execution: { status: string };
				consumedAt?: string;
				transientRetries?: number;
			};
			return { id, status: execution.status, consumedAt, transientRetries };
		}),
	).toEqual([
		{
			id: "interrupted",
			status: "queued",
			consumedAt: undefined,
			transientRetries: 0,
		},
		{
			id: "timeout",
			status: "queued",
			consumedAt: undefined,
			transientRetries: 3,
		},
	]);
	expect(await requeue()).toBe(0);
});
