import { expect, it, vi } from "vite-plus/test";
import { type DistillEnv, modelLessonDistiller } from "./lesson-distiller";

it("resolves model citations against the filtered, newest-first prompt", async () => {
	const run = vi.fn().mockResolvedValue({
		choices: [
			{
				message: {
					content:
						"- Keep commit messages concise [1, 2]\n- Use tabs for indentation [1, 2]",
				},
			},
		],
	});
	const distill = modelLessonDistiller({ AI: { run } as DistillEnv["AI"] });
	const older = {
		id: "older",
		text: "Keep commit messages concise.",
		session: "session-1",
		occurredAt: "2026-01-01T00:00:00Z",
	};
	const newer = {
		id: "newer",
		text: "Use concise commit messages.",
		session: "session-2",
		occurredAt: "2026-01-02T00:00:00Z",
	};

	const rules = await distill({
		content: "Quoted fallback",
		scope: { repo: "example", harness: "example", topic: "commits" },
		replies: [
			older,
			{
				id: "test",
				text: "This is a test.",
				session: "session-3",
				occurredAt: "2026-01-03T00:00:00Z",
			},
			newer,
		],
	});

	expect(run).toHaveBeenCalledExactlyOnceWith(
		expect.any(String),
		expect.objectContaining({
			messages: [
				{
					role: "user",
					content: expect.stringContaining(
						`[1] ${newer.text}\n[2] ${older.text}`,
					),
				},
			],
		}),
		expect.any(Object),
	);
	expect(rules).toEqual([
		{ rule: "Keep commit messages concise", sources: [newer, older] },
	]);
});
