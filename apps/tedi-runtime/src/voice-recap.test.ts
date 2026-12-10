import assert from "node:assert/strict";
import { buildVoiceCallRecap } from "./voice-recap";

function main() {
	// ── empty transcript → single-line note (call still recorded) ─────────────
	const empty = buildVoiceCallRecap({ transcript: [] });
	assert.ok(
		empty.startsWith(
			"[Voice call] Live browser voice call ended with no transcript",
		),
		"empty transcript yields no-transcript note",
	);
	assert.ok(!empty.includes("\n"), "empty recap is a single line");

	// ── whitespace-only lines are dropped (count + digest) ────────────────────
	const blankOnly = buildVoiceCallRecap({
		transcript: [
			{ role: "user", content: "   " },
			{ role: "assistant", content: "" },
		],
	});
	assert.ok(
		blankOnly.includes("no transcript"),
		"all-blank transcript counts as empty",
	);

	// ── normal recap: header turn count + duration + digest lines ─────────────
	const recap = buildVoiceCallRecap({
		transcript: [
			{ role: "user", content: "Hey, can you check the deploy status?" },
			{ role: "assistant", content: "The production deploy is green." },
		],
		durationMs: 84_000,
	});
	assert.ok(recap.startsWith("[Voice call]"), "recap header prefix");
	assert.ok(recap.includes("(2 turns, 1:24)"), "turn count + duration");
	assert.ok(
		recap.includes("- user: Hey, can you check the deploy status?"),
		"includes user line",
	);
	assert.ok(
		recap.includes("- assistant: The production deploy is green."),
		"includes assistant line",
	);

	// ── long lines are clamped with an ellipsis ───────────────────────────────
	const longText = "x".repeat(500);
	const clamped = buildVoiceCallRecap({
		transcript: [{ role: "user", content: longText }],
		maxLineChars: 50,
	});
	const userLine = clamped.split("\n").find((l) => l.startsWith("- user:"))!;
	assert.ok(userLine.endsWith("…"), "clamped line ends with ellipsis");
	assert.ok(
		userLine.length <= "- user: ".length + 50,
		"clamped line within budget",
	);

	// ── only the most recent maxLines turns are kept ──────────────────────────
	const many = buildVoiceCallRecap({
		transcript: Array.from({ length: 30 }, (_, i) => ({
			role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
			content: `line ${i}`,
		})),
		maxLines: 5,
	});
	const bodyLines = many.split("\n").filter((l) => l.startsWith("- "));
	assert.equal(bodyLines.length, 5, "digest capped at maxLines");
	assert.ok(many.includes("line 29"), "keeps the tail (most recent)");
	assert.ok(!many.includes("line 0:"), "drops the head (oldest)");
	assert.ok(
		many.startsWith("[Voice call] Live browser voice call ended (30 turns)"),
		"header counts ALL turns, not just digest",
	);

	const boundedTranscript = [
		{ role: "user" as const, content: "first" },
		{ role: "assistant" as const, content: "second" },
	];
	for (const maxLines of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
		const bounded = buildVoiceCallRecap({
			transcript: boundedTranscript,
			maxLines,
		});
		assert.equal(
			bounded,
			"[Voice call] Live browser voice call ended (2 turns).",
			`invalid transcript-line budget ${maxLines} omits the digest`,
		);
	}
	const fractional = buildVoiceCallRecap({
		transcript: boundedTranscript,
		maxLines: 1.9,
	});
	assert.deepEqual(
		fractional.split("\n").slice(1),
		["- assistant: second"],
		"fractional transcript-line budget rounds down",
	);
}

main();
