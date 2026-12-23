import { expect, onTestFinished, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withdrawLanePush } from "./lane-landing";

const WORK = "082a2ce4-9d69-4a4f-88f6-cbcfd61e12c1";
const SESSION = "t3:test-session";

test("only the owning session can withdraw a waiting push, and only when it does not hold the lock", async () => {
	const repo = mkdtempSync(join(tmpdir(), "lane-landing-"));
	onTestFinished(() => rmSync(repo, { recursive: true, force: true }));
	spawnSync("git", ["init", "-q", repo]);
	const common = join(repo, ".git");
	const script = join(repo, "snapshot/scripts/dev/push-queue.ts");
	mkdirSync(join(script, ".."), { recursive: true });
	writeFileSync(
		script,
		'process.on("SIGUSR2", () => process.exit(1)); console.log("ready"); setInterval(() => {}, 1000);',
	);
	const worker = spawn(process.execPath, [script], { stdio: "pipe" });
	onTestFinished(() => {
		worker.kill("SIGKILL");
	});
	await new Promise((ready) => worker.stdout.once("data", ready));
	const id = `${Date.now()}-${worker.pid}`;
	mkdirSync(join(common, "push-queue"));
	mkdirSync(join(common, "push-results"));
	writeFileSync(join(common, "push-queue", id), "");
	writeFileSync(join(common, "tedix-push-ticket"), id);
	writeFileSync(
		join(common, "push-results", `${id}.receipt.json`),
		JSON.stringify({
			id,
			head: "a".repeat(40),
			work: WORK,
			session: SESSION,
			dryRun: false,
		}),
	);
	const exited = new Promise<number | null>((done) =>
		worker.once("exit", done),
	);
	expect(await withdrawLanePush(repo, WORK, "t3:other")).toBeUndefined();

	const lock = join(common, "push-queue.lock");
	writeFileSync(
		lock,
		JSON.stringify({ pid: worker.pid, startedAt: Date.now() }),
	);
	expect(await withdrawLanePush(repo, WORK, SESSION)).toBeUndefined();
	rmSync(lock);

	expect(await withdrawLanePush(repo, WORK, SESSION)).toBe(id);
	expect(await exited).toBe(1);
});
