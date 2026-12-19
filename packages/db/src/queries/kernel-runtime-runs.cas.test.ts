import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { kernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import { organizations } from "../schema/organizations";
import { createMigratedPostgres } from "../test/test-postgres";
import { getKernelRuntimeRun } from "./kernel-run-reads";
import { transitionKernelRuntimeRunStatus } from "./kernel-run-updates";
import { compareAndTouchKernelRuntimeRun } from "./kernel-delegation-resolution-claims";

const READ_AT = "2026-09-26T10:00:01.000Z";

async function setup() {
	const { db, close } = await createMigratedPostgres();
	onTestFinished(close);
	await db.insert(coreTable(db, organizations)).values([
		{ id: "org-1", name: "Org One", slug: "org-1" },
		{ id: "org-2", name: "Org Two", slug: "org-2" },
	]);
	await db.insert(coreTable(db, kernelRuntimeRuns)).values({
		id: "run-1",
		organizationId: "org-1",
		conversationId: "home:main",
		status: "requires_approval",
		createdAt: "2026-09-26T10:00:00.000Z",
		updatedAt: READ_AT,
	});
	return db;
}

describe("guarded Home run transitions", () => {
	it("does not close an approval that another resolver has touched", async () => {
		const db = await setup();
		await compareAndTouchKernelRuntimeRun(db, {
			id: "run-1",
			organizationId: "org-1",
			status: "requires_approval",
			expectedUpdatedAt: READ_AT,
			updatedAt: "2026-09-26T10:00:02.000Z",
		});
		expect(
			await transitionKernelRuntimeRunStatus(db, {
				id: "run-1",
				organizationId: "org-1",
				fromStatus: "requires_approval",
				expectedUpdatedAt: READ_AT,
				patch: { status: "failed" },
			}),
		).toBe(false);
		expect(
			(await getKernelRuntimeRun(db, { id: "run-1", organizationId: "org-1" }))
				?.status,
		).toBe("requires_approval");
	});
	it("closes the matching snapshot once and keeps the organization boundary", async () => {
		const db = await setup();
		const close = (organizationId: string) =>
			transitionKernelRuntimeRunStatus(db, {
				id: "run-1",
				organizationId,
				fromStatus: "requires_approval",
				expectedUpdatedAt: READ_AT,
				patch: { status: "failed" },
			});
		expect(await close("org-2")).toBe(false);
		expect(
			await getKernelRuntimeRun(db, { id: "run-1", organizationId: "org-2" }),
		).toBeUndefined();
		expect(await close("org-1")).toBe(true);
		expect(await close("org-1")).toBe(false);
		expect(
			await getKernelRuntimeRun(db, { id: "run-1", organizationId: "org-1" }),
		).toMatchObject({ status: "failed" });
	});
	it("lets exactly one resolver holding the same read win", async () => {
		const db = await setup();
		const claim = (updatedAt: string) =>
			compareAndTouchKernelRuntimeRun(db, {
				id: "run-1",
				organizationId: "org-1",
				status: "requires_approval",
				expectedUpdatedAt: READ_AT,
				updatedAt,
			});
		expect(await claim("2026-09-26T10:00:02.000Z")).toBe(true);
		expect(await claim("2026-09-26T10:00:03.000Z")).toBe(false);
		expect(
			(await getKernelRuntimeRun(db, { id: "run-1", organizationId: "org-1" }))
				?.updatedAt,
		).toBe("2026-09-26T10:00:02.000Z");
	});

	it("refuses a run whose status or organization changed", async () => {
		const db = await setup();
		expect(
			await compareAndTouchKernelRuntimeRun(db, {
				id: "run-1",
				organizationId: "org-1",
				status: "queued",
				expectedUpdatedAt: READ_AT,
				updatedAt: "2026-09-26T10:00:02.000Z",
			}),
		).toBe(false);
		expect(
			await compareAndTouchKernelRuntimeRun(db, {
				id: "run-1",
				organizationId: "org-2",
				status: "requires_approval",
				expectedUpdatedAt: READ_AT,
				updatedAt: "2026-09-26T10:00:02.000Z",
			}),
		).toBe(false);
	});
});
