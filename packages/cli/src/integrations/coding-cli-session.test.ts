import { expect, it } from "bun:test";
import { watchCodingCliSession } from "./coding-cli-session";

const id = "00000000-0000-4000-8000-000000000145";
const line = (event: object) => JSON.stringify(event) + "\n";

it.each([
	[
		"claude -p hi --output-format stream-json --verbose",
		line({ type: "system", subtype: "init", session_id: id }),
		line({ type: "result", session_id: id, result: "OK" }),
		`claude://resume?session=${id}`,
	],
	[
		"cd /tmp && '/Applications/ChatGPT.app/codex' exec --json hi",
		"Reading additional input from stdin.\n" +
			line({ type: "thread.started", thread_id: id }),
		line({
			type: "item.completed",
			item: { type: "agent_message", text: "OK" },
		}),
		`codex://threads/${id}`,
	],
	[
		"opencode run --format json hi",
		line({ type: "step_start", sessionID: "ses_abc" }),
		line({ type: "text", sessionID: "ses_abc", part: { text: "OK" } }),
		"opencode://session/ses_abc",
	],
])(
	"links the session while the job runs: %s",
	async (command, start, end, url) => {
		const published: string[] = [];
		const watch = watchCodingCliSession(command, (text) =>
			published.push(text),
		)!;
		// Chunks do not follow line breaks.
		watch.stdout(start.slice(0, 20));
		watch.stdout(start.slice(20));
		expect(published).toEqual([JSON.stringify({ sessionUrl: url })]);
		watch.stdout(end);
		expect(JSON.parse(await watch.finish(start + end, 0))).toMatchObject({
			sessionUrl: url,
			status: "completed",
			reply: "OK",
		});
		expect(published).toHaveLength(1);
		expect(JSON.parse(await watch.finish("why it failed", 1))).toMatchObject({
			status: "ended",
			reply: "why it failed",
		});
	},
);

it("leaves other output and unsaved sessions alone", async () => {
	const watch = watchCodingCliSession("claude -p hi", () => {
		throw new Error("published");
	})!;
	watch.stdout(`See session ${id}\n{"session_id":"${id}"}\n`);
	expect(await watch.finish("plain", 0)).toBe("plain");
	expect(
		watchCodingCliSession("codex exec --ephemeral --json hi", () => {}),
	).toBeUndefined();
	expect(watchCodingCliSession("cat run.jsonl", () => {})).toBeUndefined();
});
