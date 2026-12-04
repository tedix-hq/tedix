import { execFileSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const label = "dev.tedix.runner-watchdog";
const home = homedir();
const directory = join(home, ".tedix", "ops", "runner-watchdog");
const mirror = join(directory, "commits.git");
const main = "refs/remotes/origin/main";
const minute = 60_000;

type Metrics = {
	ready: number | null;
	admissions: number | null;
	commits: number | null;
};

export function stallReasons({ ready, admissions, commits }: Metrics) {
	if (!ready) return [];
	const reasons = [];
	if (admissions === 0) reasons.push("no admissions in 60 minutes");
	if (commits === 0) reasons.push("no commits on origin/main in 90 minutes");
	return reasons;
}

export function countAdmissions(root: string, now: number) {
	const since = now - 60 * minute;
	const events = new Set<string>();
	for (const dispatcher of readdirSync(root, { withFileTypes: true })) {
		if (!dispatcher.isDirectory()) continue;
		for (const name of ["dispatcher.log", "dispatcher.log.1"]) {
			const path = join(root, dispatcher.name, name);
			// The dispatcher rotates by renaming the active log. Include its backup
			// and deduplicate lines if rotation happens while we're reading.
			try {
				if (statSync(path).mtimeMs < since) continue;
				for (const line of readFileSync(path, "utf8").split("\n")) {
					if (!line.includes('"admitted"')) continue;
					try {
						const entry = JSON.parse(line);
						const at = Date.parse(entry?.at);
						if (entry?.event === "admitted" && at > since && at <= now)
							events.add(line);
					} catch (error) {
						// The dispatcher may be in the middle of appending the last line.
						if (!(error instanceof SyntaxError)) throw error;
					}
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
	}
	return events.size;
}

export function readyCount(output: string): number {
	const page = JSON.parse(output);
	const total: unknown = page?.pagination?.total;
	if (
		typeof total !== "number" ||
		!Number.isSafeInteger(total) ||
		total < 0 ||
		!Array.isArray(page.data) ||
		page.data.length !== Math.min(total, 1) ||
		(total > 0 && page.data[0]?.dispatchState !== "ready")
	)
		throw new Error("Invalid dispatch-list ready count");
	return total;
}

function run(program: string, args: string[], input?: string) {
	return execFileSync(program, args, {
		cwd: home,
		encoding: "utf8",
		input,
		stdio: ["pipe", "pipe", "pipe"],
		timeout: 90_000,
		killSignal: "SIGKILL",
	}).trim();
}

function git(...args: string[]) {
	return run("/usr/bin/git", ["--git-dir", mirror, ...args]);
}

function refreshMain(repository: string) {
	if (!existsSync(join(mirror, "HEAD")))
		run("/usr/bin/git", ["init", "--bare", mirror]);
	git("config", "remote.origin.url", repository);
	git("config", "remote.origin.promisor", "true");
	git("config", "remote.origin.partialclonefilter", "tree:0");
	git(
		"fetch",
		"--quiet",
		"--no-tags",
		"--filter=tree:0",
		"origin",
		`+refs/heads/main:${main}`,
	);
}

function probe(name: string, read: () => number) {
	try {
		return read();
	} catch (error) {
		console.error(`${name}: ${error}`);
		process.exitCode = 1;
		return null;
	}
}

type WatchdogArgs = [
	repository: string,
	organization: string,
	workspace: string,
	workItem: string,
];

function install(args: WatchdogArgs) {
	const agentDirectory = join(home, "Library", "LaunchAgents");
	const plist = join(agentDirectory, `${label}.plist`);
	const domain = `gui/${process.getuid?.()}`;
	const script = join(directory, "runner-watchdog.ts");
	const logPath = join(directory, "launchd.log");
	mkdirSync(agentDirectory, { recursive: true });
	const xml = run(
		"/usr/bin/plutil",
		["-convert", "xml1", "-o", "-", "-"],
		JSON.stringify({
			Label: label,
			ProgramArguments: ["/usr/bin/env", "bun", script, "tick", ...args],
			WorkingDirectory: home,
			EnvironmentVariables: {
				PATH: `${home}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
				GIT_TERMINAL_PROMPT: "0",
			},
			StartInterval: 900,
			RunAtLoad: true,
			StandardOutPath: logPath,
			StandardErrorPath: logPath,
		}),
	);
	writeFileSync(`${plist}.new`, xml, { mode: 0o644 });
	run("/usr/bin/plutil", ["-lint", `${plist}.new`]);
	copyFileSync(import.meta.path, `${script}.new`);
	renameSync(`${script}.new`, script);
	renameSync(`${plist}.new`, plist);
	const loaded = Bun.spawnSync([
		"/bin/launchctl",
		"print",
		`${domain}/${label}`,
	]);
	if (loaded.success) run("/bin/launchctl", ["bootout", `${domain}/${label}`]);
	run("/bin/launchctl", ["bootstrap", domain, plist]);
	console.log(`Installed ${domain}/${label} (900-second interval)`);
}

type Delivery = { notification?: true; comment?: true };

function tick(args: WatchdogArgs, simulationLogs?: string) {
	const [repository, organization, workspace, workItem] = args;
	const selectors = ["--organization", organization, "--workspace", workspace];
	const now = Date.now();
	const ready = probe("ready Work", () =>
		readyCount(
			run("tedix", [
				...selectors,
				"work",
				"dispatch-list",
				"--input",
				'{"disposition":"accepted","dispatchReadyOnly":true,"limit":1}',
				"--json",
			]),
		),
	);
	const admissions = probe("dispatcher logs", () =>
		countAdmissions(simulationLogs ?? join(home, ".tedix", "dispatchers"), now),
	);
	const commits = probe("origin/main", () => {
		// Simulation uses the already fetched ref and doesn't modify the live mirror.
		if (!simulationLogs) refreshMain(repository);
		return Number(
			git(
				"rev-list",
				"--count",
				`--since-as-filter=@${Math.floor((now - 90 * minute) / 1000)}`,
				`--until=@${Math.floor(now / 1000)}`,
				main,
			),
		);
	});
	const metrics = { ready, admissions, commits };
	console.log(
		JSON.stringify({
			at: new Date(now),
			simulation: Boolean(simulationLogs),
			...metrics,
		}),
	);
	const reasons = stallReasons(metrics);
	const statePath = join(directory, "alert.json");
	if (reasons.length === 0) {
		if (!simulationLogs && (ready === 0 || (admissions && commits)))
			saveDelivery(statePath, {});
		if (simulationLogs) throw new Error("Simulation did not observe a stall");
		return;
	}

	const title = simulationLogs
		? "Tedix runner watchdog test"
		: "Tedix runner stall";
	const message = `${title}: ${ready} ready Work Items; ${reasons.join("; ")}. Admissions/60m: ${admissions ?? "unknown"}. Commits/90m: ${commits ?? "unknown"}.`;
	const delivery: Delivery =
		!simulationLogs && existsSync(statePath)
			? JSON.parse(readFileSync(statePath, "utf8"))
			: {};
	const destinations = {
		notification: () =>
			run("/usr/bin/osascript", [
				"-e",
				"on run argv",
				"-e",
				"display notification (item 2 of argv) with title (item 1 of argv)",
				"-e",
				"end run",
				title,
				message,
			]),
		comment: () =>
			run("tedix", [...selectors, "work", "comment", workItem, message]),
	} as const;
	for (const channel of ["notification", "comment"] as const) {
		if (delivery[channel]) continue;
		try {
			const receipt = destinations[channel]();
			console.log(`${channel}: ${receipt || "sent"}`);
			delivery[channel] = true;
			if (!simulationLogs) saveDelivery(statePath, delivery);
		} catch (error) {
			console.error(`${channel} failed: ${error}`);
			process.exitCode = 1;
		}
	}
}

function saveDelivery(path: string, delivery: Delivery) {
	writeFileSync(`${path}.new`, JSON.stringify(delivery), { mode: 0o600 });
	renameSync(`${path}.new`, path);
}

if (import.meta.main) {
	const [
		command,
		repository,
		organization,
		workspace,
		workItem,
		simulationLogs,
	] = process.argv.slice(2);
	if (
		!repository ||
		!organization ||
		!workspace ||
		!workItem ||
		!command ||
		!["install", "tick", "simulate"].includes(command) ||
		(command === "simulate") !== Boolean(simulationLogs)
	)
		throw new Error(
			"Usage: bun runner-watchdog.ts install|tick|simulate <https-repo> <organization> <workspace> <alert-work-id> [simulation-log-directory]",
		);
	const url = new URL(repository);
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	)
		throw new Error("Use an HTTPS repository URL without credentials");
	const args: WatchdogArgs = [repository, organization, workspace, workItem];
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	if (command === "install") install(args);
	else tick(args, simulationLogs);
}
