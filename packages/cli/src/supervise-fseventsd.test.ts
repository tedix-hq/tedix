import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fseventsdCheck, parseTopMemory } from "./supervise-fseventsd";

const GIB = 1024 ** 3;
const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0))
		rmSync(directory, { recursive: true, force: true });
});

function machine() {
	const directory = mkdtempSync(join(tmpdir(), "tedix-fseventsd-"));
	directories.push(directory);
	const env = { TEDIX_CONFIG_DIR: directory };
	const state = { pid: 100, shown: true, alerts: [] as string[] };
	const start = () => {
		let bytes = 0;
		const check = fseventsdCheck(env, {
			read: async () => ({ pid: state.pid, bytes }),
			processes: async () => "PID STAT\n42 T",
			notify: (_title, message) => {
				if (state.shown) state.alerts.push(message);
				return state.shown;
			},
		});
		return (gib: number) => {
			bytes = gib * GIB;
			return check();
		};
	};
	const files = (pattern: RegExp) => {
		try {
			return readdirSync(join(directory, "supervisor")).filter((name) =>
				pattern.test(name),
			);
		} catch {
			return [];
		}
	};
	return {
		state,
		start,
		snapshots: () => files(/^fseventsd-.*\.txt$/),
		log: () => {
			try {
				return readFileSync(join(directory, "supervisor.log"), "utf8")
					.trim()
					.split("\n");
			} catch {
				return [];
			}
		},
	};
}

test("fseventsd growth alerts once until its memory drops and grows again", async () => {
	const mac = machine();
	let at = mac.start();
	await at(0.01);
	await at(2);
	expect([mac.state.alerts, mac.snapshots(), mac.log()]).toEqual([[], [], []]);

	await at(2.1);
	await at(15);
	await at(1.9);
	await at(2.2);
	at = mac.start(); // A supervisor restart keeps the episode.
	await at(20);
	expect(mac.state.alerts).toHaveLength(1);
	expect(mac.state.alerts[0]).toContain("sudo killall fseventsd");
	expect(mac.state.alerts[0]).toContain("admin password");
	expect(mac.snapshots()).toHaveLength(1);
	expect(mac.log()).toHaveLength(1);

	await at(0.01);
	await at(3);
	expect(mac.state.alerts).toHaveLength(2);
	expect(mac.log()).toHaveLength(2);

	mac.state.pid = 200; // Restarted and grown again between checks.
	await at(3);
	expect(mac.state.alerts).toHaveLength(3);
});

test("an alert macOS did not show is tried again without another snapshot", async () => {
	const mac = machine();
	const at = mac.start();
	mac.state.shown = false;
	await at(3);
	mac.state.shown = true;
	await at(3);
	await at(3);
	expect(mac.state.alerts).toHaveLength(1);
	expect(mac.snapshots()).toHaveLength(1);
	expect(mac.log()).toHaveLength(1);
});

test("reads the memory column of top", () => {
	expect(parseTopMemory("Processes: 917 total\n\nMEM  \n5312K\n")).toBe(
		5312 * 1024,
	);
	expect(parseTopMemory("MEM\n77G+\n")).toBe(77 * GIB);
	expect(parseTopMemory("MEM\n")).toBeUndefined();
});
