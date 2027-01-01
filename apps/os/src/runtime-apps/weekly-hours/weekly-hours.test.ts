import { describe, expect, it } from "vite-plus/test";
import { App } from "./server.js";

const week = "2026-08-31";
const weekdays = [
	week,
	"2026-09-01",
	"2026-09-02",
	"2026-09-03",
	"2026-09-04",
] as const;
const people = ["Ava", "Ben", "Cleo", "Sana", "Tomas"].map((name) => ({
	id: name.toLowerCase(),
	name,
}));

function fixture() {
	const data = new Map<string, unknown>();
	const ctx = {
		storage: {
			kv: {
				get: (key: string) => structuredClone(data.get(key)),
				put: (key: string, value: unknown) =>
					data.set(key, structuredClone(value)),
			},
		},
	};
	const caller = (id: string, principal = { kind: "user", id }) =>
		new App(ctx, {
			CALLER: {
				role: id === "lead" ? "owner" : "use",
				actorUserId: id,
				principal,
			},
		});
	const lead = caller("lead");
	lead.setup({ people, projects: ["Project A", "Project B"] });
	return { lead, caller };
}

const offDay = (date: string, version: number) => ({
	week,
	date,
	version,
	project: null,
	entryId: undefined,
	start: "",
	end: "",
	reason: "",
	remove: false,
});

function rows(app: App) {
	const result = app.readWeek({ week });
	if ("setup" in result) throw new Error("Expected a configured app");
	return result.rows;
}

describe("Weekly hours", () => {
	it("keeps draft details private and limits reminders to the current missing person-days", () => {
		const { lead, caller } = fixture();
		for (const person of people) {
			const member = caller(person.id);
			const skip =
				person.id === "sana"
					? weekdays[2]
					: person.id === "tomas"
						? weekdays[4]
						: null;
			const dates = weekdays.filter((date) => date !== skip);
			dates.forEach((date, index) => member.saveEntry(offDay(date, index)));
		}
		expect(rows(lead).map(({ name, missing }) => [name, missing])).toEqual([
			["Ava", []],
			["Ben", []],
			["Cleo", []],
			["Sana", [weekdays[2]]],
			["Tomas", [weekdays[4]]],
		]);
		expect(rows(lead)[0]).not.toHaveProperty("entries");
		expect(rows(caller("ava")).map(({ name }) => name)).toEqual(["Ava"]);
		expect(() => caller("stranger").readWeek({ week })).toThrow("denied");
		expect(() => caller("sana").handIn({ week, version: 4 })).toThrow(
			"missingDays",
		);
		expect(() => lead.remind({ week, personId: "ava", dates: [] })).toThrow(
			"stale",
		);
		lead.remind({ week, personId: "sana", dates: [weekdays[2]] });
		expect(rows(lead)[3]?.reminder?.dates).toEqual([weekdays[2]]);
		caller("sana").saveEntry(offDay(weekdays[2]!, 4));
		expect(() =>
			lead.remind({ week, personId: "sana", dates: [weekdays[2]] }),
		).toThrow("stale");
	});

	it("keeps both revisions, refuses stale approval and splits only approved hours at midnight", () => {
		const { lead, caller } = fixture();
		const submitter = caller("ava");
		const overnight = {
			...offDay(week, 0),
			project: "Project A",
			start: "22:00",
			end: "02:00",
		};
		submitter.saveEntry(overnight);
		weekdays
			.slice(1)
			.forEach((date, index) => submitter.saveEntry(offDay(date, index + 1)));
		submitter.handIn({ week, version: 5 });
		const approval = { week, personId: "ava", revision: 1 };
		expect(() => submitter.approve(approval)).toThrow("denied");
		expect(() =>
			caller("lead", { kind: "tedi", id: "tedi" }).approve(approval),
		).toThrow("denied");
		lead.approve(approval);
		lead.approve(approval);
		const august = { month: "2026-08" };
		const september = { month: "2026-09" };
		const approvedTotal = (minutes: number) => [
			{ person: "Ava", project: "Project A", minutes },
		];
		expect(lead.readMonth(august)).toEqual(approvedTotal(120));
		expect(lead.readMonth(september)).toEqual(approvedTotal(120));

		const entryId = rows(submitter)[0]?.entries?.[0]?.id;
		const correction = { ...overnight, version: 6, entryId, end: "03:00" };
		expect(() => submitter.saveEntry(correction)).toThrow("invalid");
		submitter.saveEntry({ ...correction, reason: "Actual finish was 03:00" });
		expect(() => lead.approve(approval)).toThrow("stale");
		expect(lead.readMonth(august)).toEqual([]);
		expect(lead.readMonth(september)).toEqual([]);
		expect(rows(lead)[0]).toMatchObject({
			revision: 2,
			approvals: [{ revision: 1, by: "lead" }],
			corrections: [
				{
					before: { end: "02:00" },
					after: { end: "03:00" },
					reason: "Actual finish was 03:00",
				},
			],
		});
		lead.approve({ ...approval, revision: 2 });
		expect(lead.readMonth(august)).toEqual(approvedTotal(120));
		expect(lead.readMonth(september)).toEqual(approvedTotal(180));
	});
});
