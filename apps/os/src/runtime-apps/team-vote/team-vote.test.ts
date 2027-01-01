import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
// @ts-expect-error The app's server module is plain JavaScript.
import { App } from "./server.js";

const voters = ["alex", "maya", "robin"].map((id) => ({
	id,
	name: `${id} Example`,
}));

function app() {
	const db = new DatabaseSync(":memory:");
	const storage = {
		sql: {
			exec: (sql: string, ...params: (string | number)[]) => {
				const rows = db.prepare(sql).all(...params);
				return { toArray: () => rows };
			},
		},
		transactionSync: <T>(run: () => T) => run(),
	};
	const as = (role: string, id: string, kind = "user", workspaceAdmin?: true) =>
		new App(
			{ storage },
			{
				CALLER: {
					role,
					workspaceAdmin,
					principal: { kind, id },
					actorUserId: kind === "user" ? id : undefined,
				},
			},
		);
	return { db, as };
}

const question = {
	question: "Which day?",
	options: ["Thursday", "Friday"],
};

describe("team vote app", () => {
	it("keeps hidden names hidden from owners and freezes the numbers", () => {
		vi.useFakeTimers({ now: new Date("2027-01-01T10:00:00Z") });
		try {
			const { db, as } = app();
			const owner = as("build", "boss", "user", true);
			const agent = as("use", "helper", "tedi");
			const { id } = agent.prepare({ ...question, showNames: false });
			const start = {
				...question,
				id,
				showNames: false,
				voters,
				closesAt: "2027-01-02T10:00:00Z",
			};
			expect(agent.start(start)).toEqual({ error: "denied" });
			owner.start(start);
			expect(owner.start({ ...start, showNames: true })).toEqual({
				error: "started",
			});
			expect(agent.vote({ id, choice: 0 })).toEqual({ error: "denied" });
			expect(owner.vote({ id, choice: 0 })).toEqual({ error: "notVoter" });

			const [alex, maya, robin] = voters.map((voter) => as("use", voter.id));
			alex.vote({ id, choice: 0 });
			maya.vote({ id, choice: 0 });
			expect(owner.close({ id })).toEqual({ error: "denied" });
			robin.vote({ id, choice: 1 });
			alex.vote({ id, choice: 1 });

			const running = owner.list().votes[0];
			expect(running).toMatchObject({ voted: 3, yourChoice: null });
			expect(running).not.toHaveProperty("counts");
			expect(alex.list().votes[0].yourChoice).toBe(1);

			vi.setSystemTime(new Date("2027-01-02T10:00:01Z"));
			expect(maya.vote({ id, choice: 1 })).toEqual({ error: "closed" });
			const decision = owner.list().votes[0];
			expect(decision).toMatchObject({
				status: "closed",
				counts: [1, 2],
				voted: 3,
			});
			expect(decision).not.toHaveProperty("names");
			expect(db.prepare("SELECT count(*) AS n FROM ballots").get()).toEqual({
				n: 0,
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("lets only the asker or a workspace admin close early", () => {
		const { as } = app();
		const alex = as("use", "alex");
		const start = () =>
			alex.start({
				...question,
				showNames: true,
				voters: voters.slice(0, 2),
				closesAt: new Date(Date.now() + 60_000).toISOString(),
			}).id;
		const id = start();
		for (const other of [
			as("build", "maya"),
			as("owner", "robin"),
			as("build", "helper", "tedi"),
		]) {
			expect(other.list().votes[0].canClose).toBe(false);
			expect(other.close({ id })).toEqual({ error: "closeDenied" });
		}
		expect(alex.close({ id })).toEqual({});
		const admin = as("build", "boss", "user", true);
		expect(admin.close({ id: start() })).toEqual({});
	});

	it("names each choice when names are shown", () => {
		const { as } = app();
		const alex = as("use", "alex");
		const { id } = alex.start({
			...question,
			showNames: true,
			voters: voters.slice(0, 2),
			closesAt: new Date(Date.now() + 60_000).toISOString(),
		});
		alex.vote({ id, choice: 1 });
		expect(alex.close({ id })).toEqual({});
		expect(alex.list().votes[0]).toMatchObject({
			counts: [0, 1],
			names: [[], ["alex Example"]],
			askedBy: "alex Example",
		});
	});
});
