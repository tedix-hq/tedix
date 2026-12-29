import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type Browser, chromium } from "playwright";
import type { TestAccount } from "../../../../packages/cli/src/lane-test-signin";
import { newOrdinaryContext } from "../../dev/test-email-sign-in";

/**
 * One signed-in browser per run, so its later looks need no new sign-in email.
 * This file run as a script holds the browser. The sign-in exists only in that
 * process; the folder holds the address of its private pipe and nothing else.
 */
const idleLimit = 5 * 60_000;
const startLimit = 20_000;
/** Longer than a look in use stays silent; see the timer in `joinOpen`. */
const quietLimit = 90_000;
const addressFile = "address";

/** The agent app this look runs under. Without one, only the idle limit ends it. */
function agentProcess(): number | undefined {
	let pid = process.ppid;
	for (let step = 0; step < 12 && pid > 1; step++) {
		const facts = spawnSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], {
			encoding: "utf8",
		}).stdout?.trim();
		const [, parent, command] = facts?.match(/^(\d+)\s+(.+)$/) ?? [];
		if (!parent || !command) return;
		if (
			/^(?:claude|codex|opencode|devin|antigravity|agy)\b/i.test(
				basename(command),
			)
		)
			return pid;
		pid = Number(parent);
	}
	return;
}

/** Joins the browser of this run and account, starting it if needed. */
export async function joinKeptBrowser(
	workItemId: string,
	account: TestAccount,
): Promise<{ browser: Browser; leave: () => void } | undefined> {
	const session = process.env.TEDIX_AGENT_SESSION;
	if (!session || process.platform === "win32") return;
	const key = createHash("sha256")
		.update([session, workItemId, account].join("\n"))
		.digest("hex")
		.slice(0, 16);
	// A pipe's path must be short, which a runner's own temporary folder is not.
	const folder = `/tmp/tedix-look-${process.getuid!()}-${key}`;
	const file = join(folder, addressFile);
	const joinOpen = async () => {
		// The name can be guessed, so take only a folder this user made.
		if ((await stat(folder)).uid !== process.getuid!()) throw new Error();
		const browser = await chromium.connect(await readFile(file, "utf8"), {
			timeout: 5_000,
		});
		const inUse = () => {
			const now = new Date();
			void utimes(file, now, now).catch(() => {});
		};
		inUse();
		const timer = setInterval(inUse, 30_000);
		return {
			browser,
			leave: () => {
				clearInterval(timer);
				inUse();
			},
		};
	};
	const open = await joinOpen().catch(() => undefined);
	if (open) return open;
	// The browser gets none of the run's own credentials.
	const { HOME, PATH, PLAYWRIGHT_BROWSERS_PATH } = process.env;
	try {
		await rm(folder, { recursive: true, force: true });
		await mkdir(folder, { mode: 0o700 });
		spawn(
			process.execPath,
			[import.meta.path, folder, String(agentProcess() ?? "")],
			{
				detached: true,
				stdio: "ignore",
				env: { HOME, PATH, PLAYWRIGHT_BROWSERS_PATH, TMPDIR: folder },
			},
		).unref();
		const deadline = Date.now() + startLimit;
		while (!existsSync(file) && Date.now() < deadline) await delay(100);
		return await joinOpen();
	} catch {
		console.error("No browser could be kept open; this look uses its own.");
		return;
	}
}

const isRunning = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

async function holdBrowser(folder: string, agent: number) {
	const file = join(folder, addressFile);
	const browser = await chromium.launch();
	let address = "";
	const isOurs = async () =>
		(await readFile(file, "utf8").catch(() => "")) === address;
	try {
		await newOrdinaryContext(browser);
		address = (await browser.bind("Tedix signed-in check")).endpoint;
		await writeFile(file, address, { mode: 0o600, flag: "wx" });
		// Ends with the run's agent, or once no look has used it for a while.
		while (browser.isConnected()) {
			await delay(5_000);
			// A look that could not join starts another browser in our place.
			if (!(await isOurs())) break;
			const quiet = Date.now() - (await stat(file)).mtimeMs;
			if (quiet > idleLimit) break;
			// A look that was killed could not close its pages, and they keep
			// working. The first context holds the sign-in and has no pages.
			if (quiet > quietLimit)
				for (const left of browser.contexts().slice(1)) await left.close();
			if (agent && !isRunning(agent)) break;
		}
	} finally {
		const ours = await isOurs();
		await browser.close();
		if (ours) await rm(folder, { recursive: true, force: true });
	}
}

if (import.meta.main)
	await holdBrowser(process.argv[2]!, Number(process.argv[3]));
