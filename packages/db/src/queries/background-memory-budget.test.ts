import { createMigratedPostgres } from "../test/test-postgres";
import { expect, it } from "vite-plus/test";
import { organizations } from "../schema-pg/tables/access";
import {
	getBackgroundMemoryChangeSlotsRemaining,
	reserveBackgroundMemoryChangeSlots,
} from "./background-memory-budget";

it("reserves background memory change slots atomically, logs the cap once, and resets on a new UTC day", async () => {
	const { pg, db, engine, close } = await createMigratedPostgres();
	try {
		await pg.insert(organizations).values([
			{
				id: "fictional-lighthouse",
				name: "Lighthouse",
				slug: "lighthouse",
				metadata: { industryVertical: "fictional" },
			},
			{ id: "fictional-harbor", name: "Harbor", slug: "harbor" },
		]);
		const input = {
			organizationId: "fictional-lighthouse",
			maxSlots: 3,
			dailyLimit: 5,
		};
		expect(await reserveBackgroundMemoryChangeSlots(db, input)).toEqual({
			reserved: 3,
			capReached: false,
			logCap: false,
		});
		expect(
			await getBackgroundMemoryChangeSlotsRemaining(db, {
				organizationId: input.organizationId,
				dailyLimit: 5,
			}),
		).toBe(2);
		expect(await reserveBackgroundMemoryChangeSlots(db, input)).toEqual({
			reserved: 2,
			capReached: true,
			logCap: true,
		});
		expect(await reserveBackgroundMemoryChangeSlots(db, input)).toEqual({
			reserved: 0,
			capReached: true,
			logCap: false,
		});
		const metadata = async () =>
			(
				await engine.query<{ metadata: unknown }>(
					"SELECT metadata FROM organizations WHERE id = 'fictional-lighthouse'",
				)
			).rows[0]!.metadata;
		expect(await metadata()).toMatchObject({
			industryVertical: "fictional",
			organizationDailyBudgets: {
				backgroundMemoryChanges: { reserved: 5, capLogged: 1 },
			},
		});
		expect(
			await getBackgroundMemoryChangeSlotsRemaining(db, {
				organizationId: "fictional-harbor",
				dailyLimit: 5,
			}),
		).toBe(5);
		expect(
			await reserveBackgroundMemoryChangeSlots(db, {
				...input,
				organizationId: "missing",
			}),
		).toEqual({ reserved: 0, capReached: true, logCap: false });
		await engine.exec(
			"UPDATE organizations SET metadata=jsonb_set(metadata,'{organizationDailyBudgets,backgroundMemoryChanges,reserved}',to_jsonb('corrupt'::text)) WHERE id='fictional-lighthouse'",
		);
		expect(await reserveBackgroundMemoryChangeSlots(db, input)).toEqual({
			reserved: 0,
			capReached: true,
			logCap: false,
		});
		expect(
			await getBackgroundMemoryChangeSlotsRemaining(db, {
				organizationId: input.organizationId,
				dailyLimit: 5,
			}),
		).toBe(0);
		await engine.exec(
			"UPDATE organizations SET metadata=jsonb_set(metadata,'{organizationDailyBudgets,backgroundMemoryChanges}',jsonb_build_object('day','2000-01-01','reserved',0,'capLogged',0)) WHERE id='fictional-lighthouse'",
		);
		expect(await reserveBackgroundMemoryChangeSlots(db, input)).toEqual({
			reserved: 3,
			capReached: false,
			logCap: false,
		});
	} finally {
		await close();
	}
});
