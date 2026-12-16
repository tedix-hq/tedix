import { afterEach, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withdrawLanePush } from "./lane-landing";

const WORK = "082a2ce4-9d69-4a4f-88f6-cbcfd61e12c1";
const SESSION = "t3:test-session";
const workers: ChildProcess[] = [];
const dirs: string[] = [];

afterEach(() => {
	for (const worker of workers.splice(0)) worker.kill("SIGKILL");
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

/** A checkout with one queued push from a worker that waits like push-queue.ts. */
async function queuedPush() {
	const repo = mkdtempSync(join(tmpdir(), "lane-landing-"));
	dirs.push(repo);
	spawnSync("git", ["init", "-q", repo]);
	const common = join(repo, ".git");
	const script = join(repo, "snapshot/scripts/dev/push-queue.ts");
	mkdirSync(join(script, ".."), { recursive: true });
	writeFileSync(
		script,
		'process.on("SIGUSR2", () => process.exit(1)); console.log("ready"); setInterval(() => {}, 1000);',
	);
	const worker = spawn(process.execPath, [script], { stdio: "pipe" });
	workers.push(worker);
	await new Promise((ready) => worker.stdout!.once("data", ready));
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
	return { repo, common, id, worker, exited };
}

test("a stopped run's waiting push leaves the queue", async () => {
	const { repo, id, exited } = await queuedPush();
	expect(await withdrawLanePush(repo, WORK, "t3:other")).toBeUndefined();
	expect(await withdrawLanePush(repo, WORK, SESSION)).toBe(id);
	expect(await exited).toBe(1);
});

test("a push that holds the queue lock is left to the gate", async () => {
	const { repo, common, worker } = await queuedPush();
	writeFileSync(
		join(common, "push-queue.lock"),
		JSON.stringify({ pid: worker.pid, startedAt: Date.now() }),
	);
	expect(await withdrawLanePush(repo, WORK, SESSION)).toBeUndefined();
	expect(worker.exitCode).toBeNull();
});
