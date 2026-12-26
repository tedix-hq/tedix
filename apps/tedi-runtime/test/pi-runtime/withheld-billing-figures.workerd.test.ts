import { getAgentByName } from "agents";
import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import {
	REPEATS_UNTIL,
	WITHHELD_ANSWER,
} from "@tedix/api-contract/utils/withheld-billing";
import { expect, it } from "vite-plus/test";
import { countBillingReads } from "@tedix/api-contract/utils/billing-read-counts";
import { countAgentBillingReads } from "../../src/billing-read-counts";
import {
	withholdParentCopies,
	withholdQuotingChatRows,
} from "../../src/withheld-billing-figures";
import type { PiStorageFixture, PiStorageSnapshot } from "./storage-fixture";

const bindings = env as unknown as {
	PI_STORAGE: DurableObjectNamespace<PiStorageFixture>;
};
const fixture = (name: string) => getAgentByName(bindings.PI_STORAGE, name);
const DONE = "billing-figures-withheld:v4";

interface Part {
	type: string;
	text?: string;
	name?: string;
}
interface Stored {
	model?: { role: string; content: string | Part[]; timestamp?: number }[];
}

interface SavedTurns {
	tool: string;
	result: string;
	answer: string;
	/** What the next turn, which reads nothing, says. */
	echo: string;
}

/** Rewrites the fixture's saved turns as if they had read these figures. */
function saveTurns(
	state: DurableObjectState,
	saved: SavedTurns,
	/** When the turns after the first were saved. */
	echoedAt = 2,
) {
	let answers = 0;
	for (const { id, record } of state.storage.sql
		.exec<{ id: number; record: string }>(
			"SELECT id, record FROM pi_entries ORDER BY id",
		)
		.toArray()) {
		const entry = JSON.parse(record) as Stored;
		for (const message of entry.model ?? []) {
			const { role, content } = message;
			if (role === "user" || role === "assistant" || role === "toolResult")
				message.timestamp = answers ? echoedAt : 1;
			if (typeof content === "string" || role === "user") continue;
			for (const part of content) {
				if (part.type === "toolCall" && answers === 0) part.name = saved.tool;
				if (part.type !== "text") continue;
				if (role === "toolResult")
					part.text = answers === 0 ? saved.result : "recorded";
				else part.text = answers++ ? saved.echo : saved.answer;
			}
		}
		state.storage.sql.exec(
			"UPDATE pi_entries SET record = ? WHERE id = ?",
			JSON.stringify(entry),
			id,
		);
	}
	state.storage.kv.delete(DONE);
}

const entries = (state: DurableObjectState) =>
	JSON.stringify(
		state.storage.sql.exec("SELECT id, record FROM pi_entries").toArray(),
	);

it("replays a saved conversation without the figures an earlier turn read", async () => {
	const name = crypto.randomUUID();
	const agent = await fixture(name);
	await agent.turn("read");
	await agent.turn("echo");
	await runInDurableObject(agent, (_agent, state) =>
		saveTurns(state, {
			tool: "tedix__get_billing_overview",
			result: '{"used":4177}',
			answer: "You used 4177",
			echo: "Again: 41.77% used",
		}),
	);
	await abortAllDurableObjects();

	const reopened = await fixture(name);
	await runInDurableObject(reopened, async (actual, state) => {
		const served = JSON.stringify(
			await (await actual.nativePiSession()).messages(),
		);
		expect(served).not.toMatch(/4177|41\.77/);
		expect(served).toContain(WITHHELD_ANSWER);
		expect(served).toContain("Record one receipt then finish.");
		const originals = JSON.stringify(
			state.storage.sql.exec("SELECT record FROM withheld_records").toArray(),
		);
		expect(originals).toContain("You used 4177");
		expect(originals).toContain("41.77% used");
	});

	// The next model request replays the history.
	await reopened.turn("after");
	const { requests } = JSON.parse(
		await reopened.inspectFixture("after"),
	) as PiStorageSnapshot;
	const replayed = JSON.stringify(requests.at(-1));
	expect(replayed).toContain("no longer shown");
	expect(replayed).not.toMatch(/4177|41\.77/);
});

it("replays an old routing receipt and its echo without their figures", async () => {
	const name = crypto.randomUUID();
	const agent = await fixture(name);
	await agent.turn("read");
	await agent.turn("echo");
	const receipt = JSON.stringify({
		selected: "codex/fast",
		expectedCostUsd: 4.177,
	});
	await runInDurableObject(agent, (_agent, state) =>
		saveTurns(state, {
			tool: "tedix__get_work_item",
			result: JSON.stringify({
				title: "Import stock",
				settledCharge: { credits: 4177 },
				comments: [
					{
						body: `Jev chose codex: 41.77% remaining.\nRunner choice: ${receipt}`,
					},
				],
			}),
			answer: "Import stock runs on codex, which has 41.77% of its plan left.",
			echo: "3 of 8 rows are imported. The run cost $4.177.",
		}),
	);
	await abortAllDurableObjects();
	const reopened = await fixture(name);
	await reopened.turn("after");
	const { requests } = JSON.parse(
		await reopened.inspectFixture("after"),
	) as PiStorageSnapshot;
	const replayed = JSON.stringify(requests.at(-1));
	expect(replayed).not.toMatch(/4\.?177|41\.77/);
	for (const kept of ["Import stock runs on codex", "3 of 8 rows"])
		expect(replayed).toContain(kept);
});

it("leaves what a chat says long after it read figures alone", async () => {
	const name = crypto.randomUUID();
	const agent = await fixture(name);
	await agent.turn("read");
	await agent.turn("echo");
	const later = Date.parse(`${REPEATS_UNTIL}Z`);
	await runInDurableObject(agent, (_agent, state) => {
		saveTurns(
			state,
			{
				tool: "tedix__get_billing_overview",
				result: '{"used":4177}',
				answer: "You used 4177",
				echo: "Coverage is 81%. The part costs $64.",
			},
			later,
		);
		// The answer of that later turn, saved after the first scan.
		state.storage.kv.put(DONE, true);
		state.storage.kv.put("facet-submission-result:later", {
			text: "The part costs $64.",
		});
	});
	await abortAllDurableObjects();
	await runInDurableObject(await fixture(name), (actual, state) => {
		expect(actual.checkBillingFigures(true).matched).toBeGreaterThan(0);
		actual.checkBillingFigures(false);
		expect(entries(state)).not.toContain("4177");
		expect(entries(state)).toContain("Coverage is 81%. The part costs $64.");
		expect(state.storage.kv.get("facet-submission-result:later")).toEqual({
			text: "The part costs $64.",
		});
		expect(actual.checkBillingFigures(true)).toEqual({
			matched: 0,
			done: true,
		});
	});
});

it("withholds a plan reading that a Work note gives in plain words", async () => {
	const name = crypto.randomUUID();
	const agent = await fixture(name);
	await agent.turn("read");
	await agent.turn("echo");
	await runInDurableObject(agent, (_agent, state) => {
		saveTurns(state, {
			tool: "tedix__get_work_item",
			result: JSON.stringify({
				workItemId: "work_a",
				comments: [{ body: "Plan usage\n\nCodex\n41.77%" }],
			}),
			answer: "Import stock is open. Codex has used 41.77% of its plan.",
			echo: "Coverage is 81%.",
		});
		// Cleaned before under the rule that needed a receipt.
		state.storage.kv.put("billing-figures-withheld:v2", true);
	});
	await abortAllDurableObjects();
	await runInDurableObject(await fixture(name), (actual, state) => {
		expect(entries(state)).not.toContain("41.77");
		expect(entries(state)).toContain("Import stock is open");
		expect(entries(state)).toContain("Coverage is 81%");
		expect(actual.checkBillingFigures(true)).toEqual({
			matched: 0,
			done: true,
		});
		const kept = actual.keptBillingOriginals();
		expect(kept["conversation:originals"]).toBeGreaterThan(1);
		expect(Object.keys(kept)).toEqual(["conversation:originals"]);
		// An original that is lost, and one that readers still see, are counted.
		const [first, second] = state.storage.sql
			.exec<{ source_key: string }>(
				"SELECT source_key FROM withheld_records WHERE source = 'pi_entries' ORDER BY source_key",
			)
			.toArray();
		state.storage.sql.exec(
			"UPDATE pi_entries SET record = json_set(record, '$.model[0].timestamp', 1) WHERE id = ?",
			Number(first!.source_key),
		);
		state.storage.sql.exec(
			"DELETE FROM withheld_records WHERE source_key = ?",
			first!.source_key,
		);
		state.storage.sql.exec(
			"UPDATE pi_entries SET record = (SELECT record FROM withheld_records WHERE source_key = ?) WHERE id = ?",
			second!.source_key,
			Number(second!.source_key),
		);
		expect(actual.keptBillingOriginals()).toMatchObject({
			"conversation:missing": 1,
			"conversation:unchanged": 1,
		});
	});
});

it("cleans a long conversation in slices and goes on after a restart", async () => {
	const name = crypto.randomUUID();
	const agent = await fixture(name);
	await agent.turn("read");
	await agent.turn("echo");
	await runInDurableObject(agent, (_agent, state) => {
		saveTurns(state, {
			tool: "tedix__get_billing_overview",
			result: `4177 ${"x".repeat(300_000)}`,
			answer: "You used 4177",
			echo: "Again: 41.77% used",
		});
		// The clean-up job reads it, not the constructor.
		state.storage.kv.put(DONE, true);
	});
	await abortAllDurableObjects();
	await runInDurableObject(await fixture(name), (actual, state) => {
		expect(actual.checkBillingFigures(false).done).toBe(false);
		expect(entries(state)).toContain("41.77");
	});
	await abortAllDurableObjects();
	await runInDurableObject(await fixture(name), (actual, state) => {
		const { matched, done } = actual.checkBillingFigures(false);
		expect(done).toBe(true);
		expect(matched).toBeGreaterThan(2);
		expect(entries(state)).not.toMatch(/4177|41\.77/);
	});
});

it("leaves a conversation alone that never read figures", async () => {
	const name = crypto.randomUUID();
	const agent = await fixture(name);
	await agent.turn("plain");
	const before = await runInDurableObject(agent, (_agent, state) => {
		state.storage.sql.exec(
			"UPDATE pi_entries SET record = replace(record, 'recorded', 'use get_org_usage for this')",
		);
		state.storage.kv.delete(DONE);
		return entries(state);
	});
	await abortAllDurableObjects();
	await runInDurableObject(await fixture(name), (_agent, state) => {
		expect(entries(state)).toBe(before);
		expect(state.storage.kv.get(DONE)).toBe(true);
	});
});

it("withholds replies waiting for the daily log and keeps the rest", async () => {
	const agent = await fixture(crypto.randomUUID());
	await runInDurableObject(agent, (_agent, { storage }) => {
		const reply = "The team has used 41.77% of its plan so far.";
		storage.kv.put("memory:daily:entry:1", {
			content: `asked about usage\n${reply}`,
		});
		storage.kv.put("memory:daily:recent", [
			{ content: reply },
			{ content: "Shipped 12 fixes" },
		]);
		const input = {
			sessionKey: "chat",
			sinceMs: 0,
			figuresSinceMs: 0,
			replies: [{ text: reply, shown: WITHHELD_ANSWER }],
		};
		expect(withholdParentCopies(storage, { ...input, countOnly: true })).toBe(
			2,
		);
		expect(storage.kv.get("memory:daily:entry:1")).toEqual({
			content: `asked about usage\n${reply}`,
		});
		expect(withholdParentCopies(storage, input)).toBe(2);
		expect(withholdParentCopies(storage, { ...input, countOnly: true })).toBe(
			0,
		);
		expect(storage.kv.get("memory:daily:entry:1")).toEqual({
			content: `asked about usage\n${WITHHELD_ANSWER}`,
		});
		expect(storage.kv.get("memory:daily:recent")).toEqual([
			{ content: WITHHELD_ANSWER },
			{ content: "Shipped 12 fixes" },
		]);
	});
});

it("takes an answer someone quoted out of a chat that read no figures", async () => {
	const agent = await fixture(crypto.randomUUID());
	await agent.turn("quote");
	const { before, after, kept, left } = await runInDurableObject(
		agent,
		(_agent, state) => {
			const { storage } = state;
			const [{ id, record }] = storage.sql
				.exec<{ id: number; record: string }>(
					"SELECT id, record FROM pi_entries ORDER BY id",
				)
				.toArray()
				.filter(({ record }) => record.includes('"role":"assistant"')) as [
				{ id: number; record: string },
			];
			const entry = JSON.parse(record) as Stored;
			const message = entry.model!.find(({ role }) => role === "assistant")!;
			message.content = [
				{
					type: "text",
					text: "They wrote: get_org_usage returned 4177 credits.",
					textSignature: "signed",
				} as Part,
				{ type: "toolCall", name: "list_projects" },
			];
			const saved = JSON.stringify(entry);
			storage.sql.exec(
				"UPDATE pi_entries SET record = ? WHERE id = ?",
				saved,
				id,
			);
			const quoting = () =>
				countBillingReads(storage).counts.reduce(
					(total, count) => total + count.quoting,
					0,
				);
			const before = quoting();
			countBillingReads(storage, undefined, (table, keys) =>
				withholdQuotingChatRows(storage, table, keys),
			);
			return {
				before,
				left: quoting(),
				after: JSON.parse(
					storage.sql
						.exec<{ record: string }>(
							"SELECT record FROM pi_entries WHERE id = ?",
							id,
						)
						.one().record,
				) as Stored,
				kept:
					storage.sql
						.exec<{ record: string }>(
							"SELECT record FROM withheld_records WHERE source = 'pi_entries' AND source_key = ?",
							String(id),
						)
						.one().record === saved,
			};
		},
	);
	expect(before).toBeGreaterThan(0);
	expect(left).toBe(0);
	expect(kept).toBe(true);
	expect(
		after.model!.find(({ role }) => role === "assistant")!.content,
	).toEqual([
		{
			type: "text",
			text: "They wrote: get_org_usage returned [see /usage].",
		},
		{ type: "toolCall", name: "list_projects" },
	]);
});

it("takes quoted answers out of an agent's own store, but not out of the proofs of a run", async () => {
	const agent = await fixture(crypto.randomUUID());
	const quote = "They wrote: get_org_usage returned 4177 credits.";
	const proof = { stage: "completed", payload: { assistant: quote } };
	await runInDurableObject(agent, async (_agent, state) => {
		const { sql, kv } = state.storage;
		sql.exec(
			"CREATE TABLE IF NOT EXISTS session_entries (id TEXT PRIMARY KEY, session_key TEXT NOT NULL, type TEXT, role TEXT, content TEXT NOT NULL, ts INTEGER)",
		);
		sql.exec(
			"INSERT INTO session_entries (id, session_key, type, role, content, ts) VALUES ('turn', 's', 'message', 'assistant', ?, 1)",
			quote,
		);
		kv.put("memory:daily:entry:9", { content: quote });
		kv.put("runtime-admission-memory:run", proof);
		const count = async () =>
			Object.fromEntries(
				(await countAgentBillingReads(state)).counts
					.filter(({ quoting }) => quoting)
					.map(({ table, quoting, cleaned = 0 }) => [
						table,
						{ quoting, cleaned },
					]),
			);
		const proofs = { "agent: proofs of runs": { quoting: 1, cleaned: 0 } };
		expect(await count()).toEqual({
			"agent: key-value records": { quoting: 1, cleaned: 1 },
			"agent: session_entries": { quoting: 1, cleaned: 1 },
			...proofs,
		});
		expect(await count()).toEqual(proofs);
		expect(kv.get("runtime-admission-memory:run")).toEqual(proof);
		expect(
			sql
				.exec(
					"SELECT source_key AS key, record FROM withheld_records WHERE source = 'session_entries'",
				)
				.toArray(),
		).toEqual([{ key: "turn", record: quote }]);
	});
});
