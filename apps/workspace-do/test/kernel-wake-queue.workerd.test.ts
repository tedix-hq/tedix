import {
	acknowledgeKernelWake,
	listPendingKernelWakes,
} from "@tedix/db/queries/kernel-do-storage";
import { kernelWakeQueue } from "@tedix/db/schema-pg/tables/kernel";
import { expect, test } from "vite-plus/test";
import { coreSql } from "./storage-fence-setup";

const now = "2026-12-01T12:00:00.000Z";

test("wake pages continue past acknowledged rows and an exact retry keeps the first receipt", async () => {
	const db = coreSql.db;
	const organizationId = "interaction-store";
	const conversationId = "parent";
	const wakes = Array.from({ length: 51 }, (_, index) => ({
		id: `wake-${String(index).padStart(2, "0")}`,
		organizationId,
		parentConversationId: conversationId,
		childRunId: `task-${index}`,
		childStatus: "completed",
		queuedAt: now,
	}));
	for (const wake of wakes) await db.insert(kernelWakeQueue).values(wake);
	const page = { organizationId, limit: 50 };
	const pending = await listPendingKernelWakes(db, page);
	expect(pending.map((row) => row.id)).toEqual(
		wakes.slice(0, 50).map((row) => row.id),
	);
	const ack = {
		organizationId,
		conversationId,
		ids: pending.map((row) => row.id),
	};
	await acknowledgeKernelWake(db, {
		...ack,
		conversationId: "other",
		ackedAt: now,
	});
	expect(await listPendingKernelWakes(db, page)).toEqual(pending);
	await acknowledgeKernelWake(db, { ...ack, ackedAt: now });
	await acknowledgeKernelWake(db, {
		...ack,
		ackedAt: "2026-12-02T12:00:00.000Z",
	});
	expect(await listPendingKernelWakes(db, page)).toMatchObject([wakes[50]]);
	expect(
		(await db.select().from(kernelWakeQueue)).filter(
			(row) => row.ackedAt === now,
		),
	).toHaveLength(50);
});
