// Generate clips on the host. Pass the guest's visible editor name and spoken
// short name. No user recordings, microphone or network needed.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
const [folder, editor, short] = process.argv.slice(2);
if (!folder || !editor || !short)
	throw Error("Expected output folder and editor names or --calculator MODEL");
function record(words: string, clip: number, rate?: number) {
	execFileSync("/usr/bin/say", [
		"-v",
		"Samantha",
		...(rate ? ["-r", String(rate)] : []),
		"-o",
		join(folder, clip + ".wav"),
		"--data-format=LEI16@16000",
		words,
	]);
}

if (editor === "--calculator") {
	const turns = [
		{
			words: "Calculate thirty seven times nineteen in Calculator",
			expected: "703",
			clip: 0,
		},
		{
			words: "Now add twenty one to that result in Calculator",
			expected: "724",
			clip: 1,
		},
	];
	for (const { words, clip } of turns) record(words, clip, 158);
	await Bun.write(
		join(folder, "calculator.json"),
		JSON.stringify({ model: `Ollama · ${short}`, start: "735", turns }),
	);
	process.exit(0);
}

const chrome = "Google Chrome",
	calculator = "Calculator";
const cases: {
	words: string;
	target: string;
	newTab: boolean;
	clip: number;
}[] = [];
function add(words: string, target: string, newTab = false) {
	const clip = cases.length;
	record(words, clip);
	cases.push({ words, target, newTab, clip });
}
for (const [prefix, suffix] of [
	["", ""],
	["Please ", ""],
	["", ", please"],
	["Please, ", ""],
	["Hey Tedix, ", ""],
] as const) {
	const say = (words: string, target: string, tab = false) =>
		add(prefix + words + suffix, target, tab);
	say("Open Chrome", chrome);
	say("Open a new tab", chrome, true);
	say("Click on the " + short + " window", editor);
	say("Switch to Chrome", chrome);
	say("Create a new tab", chrome, true);
	say("Switch to " + short, editor);
	say("Open Calculator", calculator);
	say("Focus Chrome", chrome);
	say("New tab", chrome, true);
	say("Switch to Calculator", calculator);
}
await Bun.write(
	join(folder, "cases.json"),
	JSON.stringify([...cases, ...cases]),
);
