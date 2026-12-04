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

type HourlyCount = { current: number; previous: number };
const runEvents = ["admitted", "settled"] as const;
type RunEvent = (typeof runEvents)[number];
type Throughput = Record<RunEvent, HourlyCount>;

type Metrics = {
	ready: number | null;
	throughput: Throughput | null;
	commits: number | null;
};

function throughputReason(count: HourlyCount | undefined, action: RunEvent) {
	if (!count) return null;
	if (count.current === 0) return `no runs ${action} in 60 minutes`;
	if (count.current < count.previous)
		return `${action} runs fell from ${count.previous} to ${count.current} per hour`;
	return false;
}

function alertReasons({ ready, throughput, commits }: Metrics) {
	if (!ready) {
		const reason = ready === null ? null : false;
		return { admitted: reason, settled: reason, commits: reason };
	}
	return {
		admitted: throughputReason(throughput?.admitted, "admitted"),
		settled: throughputReason(throughput?.settled, "settled"),
		commits:
			commits === 0
				? "no commits on origin/main in 90 minutes"
				: commits === null
					? null
					: false,
	};
}

export function countThroughput(root: string, now: number): Throughput {
	const hourStart = now - 60 * minute;
	const since = hourStart - 60 * minute;
	const throughput = {
		admitted: { current: 0, previous: 0 },
		settled: { current: 0, previous: 0 },
	};
	for (const dispatcher of readdirSync(root, { withFileTypes: true })) {
		if (!dispatcher.isDirectory()) continue;
		const events = new Set<string>();
		for (const name of ["dispatcher.log", "dispatcher.log.1"]) {
			const path = join(root, dispatcher.name, name);
			// The dispatcher rotates by renaming the active log. Include its backup
			// and deduplicate lines if rotation happens while we're reading.
			try {
				if (statSync(path).mtimeMs < since) continue;
				for (const line of readFileSync(path, "utf8").split("\n")) {
					if (!runEvents.some((event) => line.includes(`"${event}"`))) continue;
					if (events.has(line)) continue;
					try {
						const entry = JSON.parse(line);
						const event: unknown = entry?.event;
						if (event !== "admitted" && event !== "settled") continue;
						const at = Date.parse(entry.at);
						if (!(at > since && at <= now)) continue;
						events.add(line);
						throughput[event][at > hourStart ? "current" : "previous"]++;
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
	return throughput;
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

function probe<T>(name: string, read: () => T): T | null {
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

const channels = ["notification", "comment"] as const;
type Signal = keyof ReturnType<typeof alertReasons>;
type Delivery = Partial<Record<(typeof channels)[number], Signal[]>>;

export function deliverAlert(
	title: string,
	metrics: Metrics,
	delivered: Signal[],
	send: (message: string) => void,
): Signal[] {
	const reasons = alertReasons(metrics);
	const signals = Object.keys(reasons) as Signal[];
	const pending = signals.filter(
		(signal) => reasons[signal] && !delivered.includes(signal),
	);
	if (pending.length > 0) {
		const { ready, throughput, commits } = metrics;
		send(
			`${title}: ${ready} ready Work Items; ${pending.map((signal) => reasons[signal]).join("; ")}. Admitted/60m: ${throughput?.admitted.current ?? "unknown"}. Settled/60m: ${throughput?.settled.current ?? "unknown"}. Commits/90m: ${commits ?? "unknown"}.`,
		);
	}
	// Keep receipts through a probe failure; clear them on confirmed recovery.
	return signals.filter(
		(signal) =>
			reasons[signal] ||
			(reasons[signal] === null && delivered.includes(signal)),
	);
}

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
	const throughput = probe("dispatcher logs", () =>
		countThroughput(simulationLogs ?? join(home, ".tedix", "dispatchers"), now),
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
	const metrics = { ready, throughput, commits };
	console.log(
		JSON.stringify({
			at: new Date(now),
			simulation: Boolean(simulationLogs),
			...metrics,
		}),
	);
	if (simulationLogs && !Object.values(alertReasons(metrics)).some(Boolean))
		throw new Error("Simulation did not observe a stall");
	const statePath = join(directory, "alert.json");
	const title = simulationLogs
		? "Tedix runner watchdog test"
		: "Tedix runner stall";
	const delivery: Delivery =
		!simulationLogs && existsSync(statePath)
			? JSON.parse(readFileSync(statePath, "utf8"))
			: {};
	const destinations = {
		notification: (message: string) =>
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
		comment: (message: string) =>
			run("tedix", [...selectors, "work", "comment", workItem, message]),
	} as const;
	for (const channel of channels) {
		const delivered = delivery[channel];
		try {
			const updated = deliverAlert(
				title,
				metrics,
				Array.isArray(delivered) ? delivered : [],
				(message) => {
					const receipt = destinations[channel](message);
					console.log(`${channel}: ${receipt || "sent"}`);
				},
			);
			if (
				!simulationLogs &&
				JSON.stringify(updated) !== JSON.stringify(delivered ?? [])
			) {
				delivery[channel] = updated;
				saveDelivery(statePath, delivery);
			}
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
