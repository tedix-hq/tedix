import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");

const slotIsHeld = (path: string) =>
	spawnSync("python3", [
		"-c",
		"import fcntl,sys\nfcntl.flock(open(sys.argv[1]), fcntl.LOCK_EX | fcntl.LOCK_NB)",
		path,
	]).status !== 0;

test.skipIf(process.platform === "win32")(
	"the running compiler keeps its slot until it is killed",
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "tsc-slot-"));
		writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
		writeFileSync(join(dir, "tsconfig.json"), '{"files":["a.ts"]}');
		const child = spawn(
			"python3",
			[join(import.meta.dir, "tsc-slot.py"), "--noEmit", "--watch"],
			{
				cwd: dir,
				stdio: "ignore",
				env: {
					...process.env,
					PATH: `${join(root, "node_modules/.bin")}:${process.env.PATH}`,
					TEDIX_TYPE_CHECK_SLOT_DIR: join(dir, "slots"),
				},
			},
		);
		const exited = new Promise((done) => child.once("exit", done));
		try {
			// The process is replaced in place, so wait until it is the compiler.
			const command = () =>
				spawnSync("ps", ["-o", "command=", "-p", String(child.pid)], {
					encoding: "utf8",
				}).stdout;
			while (!command().includes("/lib/tsc ")) await Bun.sleep(50);
			expect(slotIsHeld(join(dir, "slots/slot-0"))).toBe(true);
			child.kill("SIGKILL");
			await exited;
			expect(slotIsHeld(join(dir, "slots/slot-0"))).toBe(false);
		} finally {
			child.kill("SIGKILL");
			rmSync(dir, { recursive: true, force: true });
		}
	},
	30_000,
);
