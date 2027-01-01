import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
// @ts-expect-error The app's server module is plain JavaScript.
import { App } from "./server.js";

function app() {
	const db = new DatabaseSync(":memory:");
	const storage = {
		sql: {
			exec: (sql: string, ...params: (string | number | null)[]) => {
				const rows = db.prepare(sql).all(...params);
				return { toArray: () => rows };
			},
		},
		transactionSync: <T>(run: () => T) => run(),
	};
	return (
		role: string,
		id: string,
		kind = "user",
		actorUserId?: string,
		workspaceAdmin?: true,
	) =>
		new App(
			{ storage },
			{
				CALLER: {
					role,
					workspaceAdmin,
					principal: { kind, id },
					actorUserId: kind === "user" ? id : actorUserId,
				},
			},
		);
}

describe("bookings app", () => {
	it("gives a time to one of two people and books a series only whole", async () => {
		vi.useFakeTimers({ now: new Date("2027-01-01T10:00:00Z") });
		try {
			const as = app();
			const owner = as("owner", "boss", "user", undefined, true);
			const builder = as("build", "bea");
			const [alex, maya, robin] = ["alex", "maya", "robin"].map((id) =>
				as("use", id),
			);
			expect(alex.saveThing({ name: "Van" })).toEqual({ error: "notManager" });
			const { id: thingId } = owner.saveThing({
				name: "Van",
				people: [
					{ id: "alex", name: "Alex Example" },
					{ id: "maya", name: "Maya Example" },
				],
			});
			const { id: open } = owner.saveThing({ name: "Room" });
			const slot = { thingId, day: "2027-01-18", start: "09:00", end: "10:00" };

			const both = await Promise.all(
				[alex, maya].map(async (member) => member.book(slot)),
			);
			expect(
				both.filter((result: { ids?: string[] }) => result.ids),
			).toHaveLength(1);
			expect(
				both.filter((result: { error?: string }) => result.error === "taken"),
			).toHaveLength(1);
			// Touching times don't overlap.
			expect(
				maya.book({ ...slot, start: "10:00", end: "11:00" }).ids,
			).toHaveLength(1);
			expect(robin.book({ ...slot, start: "12:00", end: "13:00" })).toEqual({
				error: "notAllowed",
			});

			const series = { ...slot, day: "2027-01-04", weeks: 4 };
			expect(alex.book(series)).toMatchObject({
				error: "taken",
				taken: [{ day: "2027-01-18" }],
			});
			expect(owner.list({ from: "2027-01-04" }).bookings).toEqual([]);

			const { ids } = alex.book({ ...series, start: "14:00", end: "15:00" });
			// Building apps doesn't make someone a manager of Bookings.
			expect(maya.cancel({ id: ids[1] })).toEqual({ error: "notYours" });
			expect(builder.cancel({ id: ids[1] })).toEqual({ error: "notYours" });
			expect(builder.removeThing({ id: thingId })).toEqual({
				error: "notManager",
			});
			const own20 = { ...slot, day: "2027-01-20" };
			const [mayas] = maya.book(own20).ids;
			const [beas] = builder.book({ ...own20, thingId: open }).ids;
			expect(builder.cancel({ id: beas })).toEqual({});
			expect(builder.cancel({ id: mayas })).toEqual({ error: "notYours" });
			// An admin cancels anyone's, also through an agent acting for them.
			expect(
				as("owner", "helper", "external_agent", "boss", true).cancel({
					id: mayas,
				}),
			).toEqual({});
			expect(alex.cancel({ id: ids[1], following: true })).toEqual({});
			expect(
				owner
					.list({ from: "2027-01-04", days: 31 })
					.bookings.filter((row: { start: string }) => row.start === "14:00"),
			).toHaveLength(1);

			// An agent books for its person, and never for itself.
			const own = { ...slot, day: "2027-01-19" };
			expect(as("use", "helper", "tedi").book(own)).toEqual({
				error: "denied",
			});
			expect(
				as("use", "helper", "external_agent", "alex").book(own).ids,
			).toHaveLength(1);
			expect(owner.removeThing({ id: thingId })).toEqual({});
		} finally {
			vi.useRealTimers();
		}
	});
});
