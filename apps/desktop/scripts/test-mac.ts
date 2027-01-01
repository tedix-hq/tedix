#!/usr/bin/env bun
/**
 * A throwaway Mac for checking the desktop app: `bun apps/desktop/scripts/test-mac.ts help`.
 * It drives the virtual Mac's own screen, so it works while this Mac is locked
 * and never sees this Mac's screen. It acts only on Macs it created, always
 * from the public image, never from a virtual Mac someone else set up.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statfsSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const IMAGE = "ghcr.io/cirruslabs/macos-tahoe-vanilla:latest";
const STATE = join(homedir(), "Library/Caches/tedix-test-mac");
/** Screenshots and clicks share this width, whatever the Mac's resolution. */
const WIDTH = 1024;
const HOURS = 2;
const MIN_FREE_GB = 100;
const VNC_URL = /vnc:\/\/:([^@\s]+)@(127\.0\.0\.1):(\d+)/;
const HELP = `Usage: bun apps/desktop/scripts/test-mac.ts <command>
  create                 start a new throwaway Mac and print its name
  shot <name> <file.png> save its screen, ${WIDTH} pixels wide
  click <name> <x> <y>   click at a point of the last screenshot
  type <name> <text>     type US-keyboard text where the cursor is
  key <name> <key>       press a key or chord: enter, tab, ctrl-meta-shift-space
  delete <name>          stop and delete it
Each Mac deletes itself after ${HOURS} hours.`;

function fail(message: string): never {
	console.error(message);
	process.exit(1);
}

function run(command: string, args: string[]) {
	const result = spawnSync(command, args, { encoding: "utf8" });
	if (result.error) fail(`Could not run ${command}: ${result.error.message}`);
	return { ok: result.status === 0, out: result.stdout + result.stderr };
}

function must(command: string, args: string[], problem: string): string {
	const { ok, out } = run(command, args);
	return ok ? out : fail(`${problem}\n${out.trim()}`);
}

function program(name: string): string {
	return Bun.which(name) ?? fail(`${name} is not installed on this Mac.`);
}

/** The folder of a Mac this script created; any other name is refused. */
function owned(name: string | undefined): string {
	const dir = join(STATE, name ?? "");
	if (!name || !/^tedix-check-[0-9a-f]{8}$/.test(name) || !existsSync(dir))
		fail(`${name ?? "(no name)"} is not a Mac this script created.`);
	return dir;
}

const label = (name: string) => `dev.tedix.${name}`;

function vnc(dir: string, actions: string[]): void {
	const log = readFileSync(join(dir, "vm.log"), "utf8");
	const [, password, host, port] =
		VNC_URL.exec(log) ??
		fail("This Mac has no screen yet. Try again in a few seconds.");
	must(
		program("uvx"),
		[
			...["-q", "--from", "vncdotool==2.0.0", "vncdo", "-t", "40"],
			...["--delay", "40", "-s", `${host}::${port}`, "-p", password!],
			...actions,
		],
		"Could not reach this Mac's screen.",
	);
}

function deleteMac(name: string): void {
	const dir = owned(name);
	run("launchctl", ["remove", label(name)]);
	run(program("tart"), ["stop", name]);
	const { ok, out } = run(program("tart"), ["delete", name]);
	if (!ok && !/does not exist/.test(out))
		fail(`Could not delete ${name}.\n${out.trim()}`);
	rmSync(dir, { recursive: true, force: true });
}

async function create(): Promise<void> {
	const tart = program("tart");
	program("uvx");
	if (
		!must(tart, ["list", "--quiet"], "Could not list images.").includes(IMAGE)
	)
		fail(
			`The image ${IMAGE} is not on this Mac. It is about 28 GB; ask the owner of this Mac to add it.`,
		);
	const disk = statfsSync(homedir());
	if ((disk.bavail * disk.bsize) / 1e9 < MIN_FREE_GB)
		fail(`This Mac has less than ${MIN_FREE_GB} GB free.`);

	const name = `tedix-check-${randomBytes(4).toString("hex")}`;
	const dir = join(STATE, name);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const log = join(dir, "vm.log");
	must(tart, ["clone", IMAGE, name], "Could not create the Mac.");
	// launchd keeps the Mac running after this command ends. When it stops, for
	// any reason, the same job deletes it.
	const job = `"$1" run --no-audio --no-graphics --vnc-experimental "$2" & mac=$!
(sleep ${HOURS * 3600}; kill $mac) & timer=$!
wait $mac; kill $timer; "$1" delete "$2"; launchctl remove "$3"`;
	must(
		"launchctl",
		[
			...["submit", "-l", label(name), "-o", log, "-e", log, "--"],
			...["/bin/sh", "-c", job, "sh", tart, name, label(name)],
		],
		"Could not start the Mac.",
	);
	for (let i = 0; i < 60; i++) {
		await Bun.sleep(1000);
		const text = existsSync(log) ? readFileSync(log, "utf8") : "";
		// Tart's loopback VNC server can be used even when the guest has no IP.
		if (VNC_URL.test(text)) {
			console.log(name);
			console.error(
				"VNC is ready. Take screenshots until the desktop shows.\n" +
					"Guest internet access is unknown. Check from the guest's Terminal:\n" +
					"curl --noproxy '*' -fsS -o /dev/null --max-time 15 https://downloads.tedix.dev/desktop/nightly/latest.json && echo 'Guest can reach Tedix downloads directly.' || echo 'Guest has no confirmed direct internet access: Tedix downloads could not be reached.'\n" +
					"If the check fails, see apps/desktop/README.md for the optional host proxy at 192.168.64.1.",
			);
			return;
		}
		if (/error|exceeds/i.test(text)) {
			deleteMac(name);
			fail(
				`The Mac did not start. macOS runs two virtual Macs at a time; if both are taken, wait. Never stop one you did not create.\n${text.trim()}`,
			);
		}
	}
	deleteMac(name);
	fail("The Mac did not show a VNC address within a minute and was deleted.");
}

const pixels = (file: string) =>
	Number(
		/pixelWidth: (\d+)/.exec(run("sips", ["-g", "pixelWidth", file]).out)?.[1],
	);

function shot(name: string, file: string | undefined): void {
	const dir = owned(name);
	if (!file?.endsWith(".png")) fail("Name a .png file to save.");
	const target = resolve(file);
	vnc(dir, ["capture", target]);
	writeFileSync(join(dir, "scale"), String(pixels(target) / WIDTH));
	must("sips", ["-Z", String(WIDTH), target], "Could not resize the picture.");
}

function click(name: string, x: number, y: number): void {
	const dir = owned(name);
	if (!(x >= 0 && x < WIDTH && y >= 0 && y < WIDTH))
		fail("Give x and y as points of the last screenshot.");
	const scale = join(dir, "scale");
	if (!existsSync(scale)) fail("Take a screenshot first.");
	const at = [x, y].map((n) =>
		String(Math.round(n * Number(readFileSync(scale, "utf8")))),
	);
	vnc(dir, ["move", ...at, "pause", "0.2", "click", "1"]);
}

/** Characters of a US keyboard that need Shift, with the key they sit on. */
const SHIFTED = Object.fromEntries(
	[...'~!@#$%^&*()_+{}|:"<>?'].map((c, i) => [c, "`1234567890-=[]\\;',./"[i]!]),
);

/** Keys the screen tool knows by name only. */
const KEY_NAMES: Record<string, string> = { " ": "space", "-": "minus" };

function type(name: string, text: string | undefined): void {
	const dir = owned(name);
	if (!text || !/^[ -~]+$/.test(text)) fail("Give plain text on one line.");
	vnc(
		dir,
		[...text].flatMap((c) => {
			const plain = SHIFTED[c] ?? c.toLowerCase();
			const key = ["key", KEY_NAMES[plain] ?? plain];
			return plain === c || c === " "
				? key
				: ["keydown", "shift", ...key, "keyup", "shift"];
		}),
	);
}

function key(name: string, pressed: string | undefined): void {
	const dir = owned(name);
	if (!pressed || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(pressed))
		fail("Name a key or a hyphen-separated chord, like ctrl-meta-shift-space.");
	vnc(dir, ["key", pressed]);
}

const [command, name = "", ...rest] = process.argv.slice(2);
if (command === "create") await create();
else if (command === "shot") shot(name, rest[0]);
else if (command === "click") click(name, Number(rest[0]), Number(rest[1]));
else if (command === "type") type(name, rest.join(" "));
else if (command === "key") key(name, rest[0]);
else if (command === "delete") deleteMac(name);
else console.log(HELP);
