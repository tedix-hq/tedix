import { expect, test } from "bun:test";
import {
	mkdir,
	mkdtemp,
	rm,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recentChats } from "./recent-chats";

test("recent chats orders both providers and skips links, other files and unfinished sessions", async () => {
	const home = await mkdtemp(join(tmpdir(), "recent-chats-"));
	try {
		const claude = join(home, ".claude/projects/-demo");
		const codex = join(home, ".codex/sessions/2026/10/01");
		await mkdir(claude, { recursive: true });
		await mkdir(codex, { recursive: true });
		const older = join(claude, "2202c696-a95b-4101-b511-8564d675d253.jsonl");
		const claudeTurn = (content: string) =>
			JSON.stringify({ type: "user", message: { role: "user", content } });
		await writeFile(older, claudeTurn("Earlier"));
		await utimes(older, 1, 1);
		const newer = join(codex, "rollout-demo.jsonl");
		await writeFile(
			newer,
			JSON.stringify({
				type: "event_msg",
				payload: { type: "user_message", message: "Latest" },
			}),
		);
		await writeFile(join(codex, "rollout-unfinished.jsonl"), "{");
		await writeFile(join(codex, "unrelated.jsonl"), claudeTurn("Ignore"));
		await symlink(older, join(codex, "rollout-link.jsonl"));
		await symlink(claude, join(home, ".claude/projects/-linked"));
		const transcripts = (await recentChats(home)).map(
			({ chat }) => chat.transcript,
		);
		expect(
			transcripts.map(({ provider, messages }) => [
				provider,
				messages[0]?.text,
			]),
		).toEqual([
			["codex", "Latest"],
			["claude-code", "Earlier"],
		]);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

test("recent chats shows six readable sessions per provider when a newer one fails", async () => {
	const home = await mkdtemp(join(tmpdir(), "recent-chats-"));
	try {
		const claude = join(home, ".claude/projects/-demo");
		const codex = join(home, ".codex/sessions/2026/10/01");
		await mkdir(claude, { recursive: true });
		await mkdir(codex, { recursive: true });
		// Age 1 is the newest. The second newest of each provider is half-written.
		for (let age = 1; age <= 8; age++) {
			const files = [
				[
					join(claude, `2202c696-a95b-4101-b511-8564d675d25${age}.jsonl`),
					{ type: "user", message: { role: "user", content: `${age}` } },
				],
				[
					join(codex, `rollout-${age}.jsonl`),
					{
						type: "event_msg",
						payload: { type: "user_message", message: `${age}` },
					},
				],
			] as const;
			for (const [path, turn] of files) {
				await writeFile(path, age === 2 ? "{" : JSON.stringify(turn));
				await utimes(path, 100 - age, 100 - age);
			}
		}
		const chats = await recentChats(home);
		for (const provider of ["claude-code", "codex"])
			expect(
				chats
					.filter(({ chat }) => chat.transcript.provider === provider)
					.map(({ chat }) => chat.transcript.messages[0]?.text),
			).toEqual(["1", "3", "4", "5", "6", "7"]);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});
