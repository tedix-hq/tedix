import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { SqliteAgentAlarms } from "./alarms";
import { SqliteAgentStorage } from "./sql-storage";

test("drops malformed alarms, continues after handler failure, and re-arms the timer", async () => {
	using db = new Database(":memory:");
	const storage = new SqliteAgentStorage("test", {
		sql: {
			exec(sql, ...params) {
				const statement = db.query(sql);
				const rows = statement.all(...params);
				const { changes } = db.query("SELECT changes() AS changes").get() as {
					changes: number;
				};
				return { toArray: () => rows, rowsWritten: changes };
			},
		},
		transactionSync: (callback) => db.transaction(callback)(),
	});
	let timer: number | null = null;
	const alarms = new SqliteAgentAlarms(storage, {
		async setAlarm(at) {
			timer = at;
		},
		async deleteAlarm() {
			timer = null;
		},
		async getAlarm() {
			return timer;
		},
	});
	const malformed = await alarms.schedule(1, null);
	await storage.exec(
		"UPDATE agent_runtime_alarms SET alarm_payload = ? WHERE alarm_id = ?",
		["{", malformed.id],
	);
	const first = await alarms.schedule(2, "first");
	const second = await alarms.schedule(3, "second");
	const future = await alarms.schedule(4, "future");
	const delivered: string[] = [];
	alarms.onAlarm(async (alarm) => {
		delivered.push(alarm.id);
		if (alarm.id === first.id) throw new Error("Handler failed");
	});

	expect(await alarms.dispatchDue(3)).toEqual([first, second]);
	expect(delivered).toEqual([first.id, second.id]);
	expect(await alarms.list()).toEqual([future]);
	expect(timer).toBe(future.at);
});
