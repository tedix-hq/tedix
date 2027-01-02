// Approves a click or a key on a made-up screen, changes it, then asks the
// native helper to deliver. Needs a Mac with swiftc; touches no app and needs no permission:
// bun apps/desktop/scripts/mac-stale-target/run.ts [another main.swift]
import { $, spawn } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const out = await mkdtemp(join(tmpdir(), "mac-stale-target-"));
// Stand in for the screen, the front app and the delivery of input only.
// Reading the target, fingerprinting it and refusing are the shipped code.
let source = await Bun.file(
	process.argv[2] ??
		join(import.meta.dir, "../../native/mac-control/main.swift"),
).text();
for (const [from, to] of [
	['session["CGSSessionScreenIsLocked"] as? Bool != true', "true"],
	[
		"let app = NSWorkspace.shared.frontmostApplication,",
		"let app = Optional(NSRunningApplication.current),",
	],
	['app.bundleIdentifier != "com.apple.loginwindow",', ""],
	["CGDisplayIsActive(r.display) != 0,", ""],
	[
		"guard NSWorkspace.shared.frontmostApplication?.processIdentifier == r.pid else",
		"guard r.pid > 0 else",
	],
	[
		"if let error = executor.perform(action, text: r.text, bounds: displayBounds, pid: r.pid, timed: r.timing != nil) {\n        fail(error)\n    }",
		'print("DELIVERED")',
	],
	// No listening to this Mac's mouse and keyboard.
	["{ watchPhysicalInput() }", "{}"],
]) {
	if (source.split(from!).length !== 2)
		throw Error("Stand-in no longer matches: " + from);
	source = source.replace(from!, () => to!);
}
const helper = join(out, "helper"),
	screen = join(out, "screen.json");
await Bun.write(join(out, "main.swift"), source);
const rest = ["input", "target", "insertion"].map((name) =>
	join(import.meta.dir, `../../native/mac-control/${name}.swift`),
);
await $`swiftc ${join(out, "main.swift")} ${rest} ${join(import.meta.dir, "fake.swift")} -o ${helper}`.quiet();

// Two rows that look alike but for their names, each with a Delete button.
// 1 app, 2 and 3 windows, 4 table, 10/20 rows, 11/21 names, 12/22 buttons.
const button = (row: string) => ({
	AXRole: "AXButton",
	AXTitle: "Delete",
	AXParent: row,
	AXWindow: "2",
});
const row = (name: string, remove: string) => ({
	AXRole: "AXRow",
	AXParent: "4",
	AXWindow: "2",
	AXChildren: [name, remove],
});
const words = (parent: string, value: string) => ({
	AXRole: "AXStaticText",
	AXValue: value,
	AXParent: parent,
});
const approvedScreen = {
	pid: 500,
	hit: "12",
	nodes: {
		"2": { AXRole: "AXWindow", AXTitle: "Files" },
		"3": { AXRole: "AXWindow", AXTitle: "Files" },
		"4": { AXRole: "AXTable", AXParent: "2", AXWindow: "2" },
		"10": row("11", "12"),
		"11": words("10", "Budget report 2025"),
		"12": button("10"),
		"20": row("21", "22"),
		"21": words("20", "Budget report 2026"),
		"22": button("20"),
	} as Record<string, Record<string, unknown>>,
};
type Screen = typeof approvedScreen;
const changes: Record<string, (screen: Screen) => void> = {
	unchanged: () => {},
	// The other row's look-alike button is now where the approved one was.
	reorder: (s) => (s.hit = "22"),
	// A list that reuses its views: the same button now deletes the other item.
	"reorder, reused view": (s) => {
		s.nodes["11"]!.AXValue = "Budget report 2026";
		s.nodes["21"]!.AXValue = "Budget report 2025";
	},
	// Same words, same place, another element.
	replace: (s) => {
		s.nodes["13"] = button("10");
		s.nodes["10"]!.AXChildren = ["11", "13"];
		s.hit = "13";
	},
	// The approved button itself, now in another window that looks the same.
	leave: (s) => {
		for (const id of ["4", "10", "12"]) s.nodes[id]!.AXWindow = "3";
		s.nodes["4"]!.AXParent = "3";
	},
};

async function helperRun(args: string[], on: Screen, request: object) {
	await Bun.write(screen, JSON.stringify(on));
	const child = spawn([helper, ...args], {
		env: { ...process.env, FAKE_AX: screen },
		stdin: new Blob([JSON.stringify(request)]),
		stdout: "pipe",
	});
	const said = (await new Response(child.stdout).text()).trim().split("\n");
	await child.exited;
	return said;
}

let failed = false;
const request = {
	action: "click",
	x: 500,
	y: 500,
	x2: 0,
	y2: 0,
	text: "",
	display: 1,
	pid: approvedScreen.pid,
};
for (const [name, change] of Object.entries(changes)) {
	// One reviewed step, as in the app: no window grant.
	const [target] = await helperRun(["inspect"], approvedScreen, request);
	const now = structuredClone(approvedScreen);
	change(now);
	const said = await helperRun([], now, { ...request, target });
	const delivered = said.filter((line) => line === "DELIVERED").length;
	const ok = delivered === (name === "unchanged" ? 1 : 0);
	failed ||= !ok;
	console.log(
		`${ok ? "ok  " : "FAIL"} ${name}: ${delivered} delivery, helper said ${JSON.stringify(said.join(" "))}`,
	);
}
// Keys go to the focused control. One that a key activates is named, so that
// the risk check can ask. A field is not, and nor is a button around it.
const dialogue = (focus: string) => ({
	pid: 500,
	hit: "12",
	nodes: {
		"1": { AXFocusedUIElement: focus },
		"2": { AXRole: "AXWindow", AXTitle: "Mail" },
		"12": {
			AXRole: "AXButton",
			AXTitle: "Senden",
			AXParent: "2",
			AXWindow: "2",
		},
		"13": {
			AXRole: "AXButton",
			AXTitle: "Delete",
			AXParent: "2",
			AXWindow: "2",
		},
		"14": { AXRole: "AXTextField", AXParent: "13", AXWindow: "2" },
		"15": {
			AXRole: "AXButton",
			AXTitle: "Allow",
			AXParent: "2",
			AXWindow: "2",
		},
	},
});
for (const [name, action, text, focus, label, moved] of [
	["Space on a button", "press", "space", "12", "Senden", "13"],
	["Return on a button", "press", "return", "12", "Senden", "13"],
	["a typed space on a button", "type", " ", "12", "Senden", "13"],
	["Space in a field", "press", "space", "14", "", "12"],
	["Space on a permission button", "press", "space", "15", undefined, ""],
] as const) {
	const keys = { ...request, action, text, x: 0, y: 0 };
	const [target, named] = await helperRun(["inspect"], dialogue(focus), keys);
	if (label === undefined) {
		const ok = target === "Permission requires the person";
		failed ||= !ok;
		console.log(
			`${ok ? "ok  " : "FAIL"} ${name}: refused with ${JSON.stringify(target)}`,
		);
		continue;
	}
	for (const [when, now, wanted] of [
		["unchanged", focus, 1],
		["focus moved", moved, 0],
	] as const) {
		const said = await helperRun([], dialogue(now), { ...keys, target });
		const delivered = said.filter((line) => line === "DELIVERED").length;
		const ok = delivered === wanted && named === label;
		failed ||= !ok;
		console.log(
			`${ok ? "ok  " : "FAIL"} ${name}, ${when}: named ${JSON.stringify(named)}, ${delivered} delivery`,
		);
	}
}
await rm(out, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
