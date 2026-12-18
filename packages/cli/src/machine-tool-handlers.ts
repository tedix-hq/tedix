import { lstat, readdir, readFile, statfs } from "node:fs/promises";
import { cpus, freemem, homedir, loadavg, totalmem, uptime } from "node:os";
import { basename, join } from "node:path";
import {
	isMachineHomePath,
	MACHINE_READ_TOOL_NAMES,
	type MachineToolInput,
	type StoredMachineToolName,
} from "@tedix/api-contract/schemas/machines";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { laneChildEnv } from "./lane-child-env";
import { laneCommand } from "./lane-command";
import { requestLocalDispatch } from "./lane-dispatch-wake";
import { machineHome, supportsMachineImageRead } from "./lane-machine-home";
import {
	type MachineCommandContext,
	machineWorkspaces,
} from "./lane-machine-workspaces";
import {
	answerChatTurnWithClaude,
	answerChatTurnWithLocalModel,
} from "./machine-chat-turn";
import { parseMacMemory } from "./machine-memory";
import { readRunnerState } from "./machine-runner-state";
import {
	COMMIT_FILES_LOG_ARGS,
	formatLiveShipOwed,
	ghApiBytes,
	type LiveShipOwed,
	owedCommits,
	parseCommitFiles,
	publicDeployedSha,
	readLatestShipPlan,
	readShipSurfaces,
	shipReceiptsRepository,
} from "./ship-plan";
import { REGENERABLE_DIRECTORIES } from "./lane-retention-config";
import { runFolderStates } from "./lane-retention-runs";
import { cleanStorage, readStorage } from "./storage";
import { quickStorage } from "./storage-blocks";
import { resolveCliApiUrl } from "./workspace-resolver";
import { readRunnerDuties, runnersForWork } from "./supervise-runner-records";

const FILE_LINE_LIMIT = 400;
const LINE_LIMIT = 300;
const FETCH_INTERVAL_MS = 60_000;
/** How long the run folder walk may take before it reports what it has. */
const RUN_FOLDER_BUDGET_MS = 30_000;
/**
 * The runner's own copy of main. A ref of its own, so refreshing it never
 * contends with the fetch that prepares a run's checkout.
 */
const MAIN_REF = "refs/tedix/machine-tools/main";
const SERVICES = ["api", "mcp", "os"] as const;
const FAILURE_LINE = /##\[error\]|FAIL|error TS|AssertionError/;
const CI_RUN_FIELDS =
	"databaseId,workflowName,displayTitle,status,conclusion,headSha,headBranch,event,createdAt,url";

type CommandResult = Awaited<ReturnType<typeof laneCommand>>;
export type MachineToolHandler = (
	input: MachineToolInput,
	context?: MachineCommandContext,
) => Promise<string>;

function failure(what: string, result: CommandResult): Error {
	if (result.error?.code === "ETIMEDOUT")
		return new Error(`${what} did not finish in time`);
	if (result.error?.code === "ENOENT")
		return new Error(`${what} needs a program this machine does not have`);
	return new Error(
		`${what} failed: ${(result.stderr || result.error?.message || `exit ${result.status}`).trim().slice(0, 400)}`,
	);
}

const overflowed = (result: CommandResult) =>
	result.error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";

export function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** The handler of every machine tool, for one runner's source checkout. */
export function machineToolHandlers(options: {
	/** The runner's own source checkout of the connected repository. */
	checkout: string;
	/** The Tedix settings folder that holds `dispatchers/`. */
	configDir: string;
	organization?: string;
	env?: NodeJS.ProcessEnv;
	/**
	 * Also answer the write tools and read the owner's home folder; only for
	 * `machineWriteMode: "allow"`.
	 */
	write?: boolean;
	approvedFolders?: Readonly<Record<string, string>>;
	/** The owner's home folder. */
	home?: string;
	fetch?: typeof fetch;
}): Record<(typeof MACHINE_READ_TOOL_NAMES)[number], MachineToolHandler> &
	Partial<Record<StoredMachineToolName, MachineToolHandler>> {
	const { checkout } = options;
	const env = options.env ?? process.env;
	const base = laneChildEnv(env);
	const gitEnv = {
		...base,
		GIT_LITERAL_PATHSPECS: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_OPTIONAL_LOCKS: "0",
	};
	const ghEnv = { ...base, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" };
	const git = (
		args: string[],
		timeout = 20_000,
		maxBuffer = 16 * 1024 * 1024,
	) =>
		laneCommand("git", ["-C", checkout, ...args], {
			timeout,
			maxBuffer,
			env: gitEnv,
		});
	const gh = (args: string[], timeout = 30_000) =>
		laneCommand("gh", args, {
			cwd: checkout,
			timeout,
			maxBuffer: 64 * 1024 * 1024,
			env: ghEnv,
		});

	let fetchedAt = Number.NEGATIVE_INFINITY;
	let fetching: Promise<unknown> | undefined;
	/** The commit main points at, refreshed at most once a minute. */
	async function mainCommit(): Promise<string> {
		if (Date.now() - fetchedAt >= FETCH_INTERVAL_MS && !fetching) {
			fetchedAt = Date.now();
			fetching = git(
				["fetch", "--no-tags", "origin", `+refs/heads/main:${MAIN_REF}`],
				60_000,
			).finally(() => {
				fetching = undefined;
			});
		}
		await fetching;
		// A failed refresh leaves the last copy; before the first, the run fetch's.
		for (const ref of [MAIN_REF, "refs/remotes/origin/main"]) {
			const found = await git([
				"rev-parse",
				"--verify",
				"--quiet",
				`${ref}^{commit}`,
			]);
			if (found.status === 0 && found.stdout.trim()) return found.stdout.trim();
		}
		throw new Error("This machine's checkout has no copy of main yet");
	}

	async function resolveCommit(sha: string, label: string): Promise<string> {
		const resolved = await git([
			"rev-parse",
			"--verify",
			"--quiet",
			"--end-of-options",
			`${sha.toLowerCase()}^{commit}`,
		]);
		if (resolved.status !== 0)
			throw new Error(`The ${label} commit ${sha} could not be resolved`);
		return resolved.stdout.trim();
	}

	let repository: string | undefined;
	/** `owner/name` of the checkout's `origin` remote. */
	async function repositoryName(): Promise<string> {
		if (repository) return repository;
		const remote = await git(["remote", "get-url", "origin"]);
		const match =
			/github\.com[:/]([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(
				remote.stdout.trim(),
			);
		if (remote.status !== 0 || !match)
			throw new Error("The checkout's origin is not a repository CI can read");
		repository = `${match[1]}/${match[2]}`;
		return repository;
	}

	/** Run folders of every runner grouped by state, with allocated bytes. */
	async function runFolderUsage() {
		const root = join(options.configDir, "dispatchers");
		const deadline = Date.now() + RUN_FOLDER_BUDGET_MS;
		const folders: Array<{
			runner: string;
			name: string;
			state: string;
			bytes: number;
		}> = [];
		let partial = false;
		for (const runner of (
			await readdir(root).catch(() => [] as string[])
		).sort()) {
			const states = runFolderStates(join(root, runner));
			if (!states.size) continue;
			const measured = await quickStorage(join(root, runner, "runs"), {
				unwalked: REGENERABLE_DIRECTORIES,
				deadline,
			});
			partial ||= measured.partial;
			for (const area of measured.areas.filter(({ name }) => states.has(name)))
				folders.push({
					runner,
					name: area.name,
					state: states.get(area.name) ?? "no-receipt",
					bytes: area.bytes,
				});
		}
		const byState = new Map<string, { folders: number; bytes: number }>();
		for (const { state, bytes } of folders) {
			const entry = byState.get(state) ?? { folders: 0, bytes: 0 };
			entry.folders += 1;
			entry.bytes += bytes;
			byState.set(state, entry);
		}
		return {
			byState: [...byState]
				.map(([state, entry]) => ({ state, ...entry }))
				.sort((a, b) => b.bytes - a.bytes),
			largest: folders.sort((a, b) => b.bytes - a.bytes).slice(0, 10),
			partial,
		};
	}

	async function machineHealth(): Promise<string> {
		const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
		const admission = (bytes?: number) =>
			`Admission-available memory: ${bytes === undefined ? "unknown" : `${bytes} bytes (${(bytes / 1024 ** 3).toFixed(1)} GiB)`}`;
		const [one, five, fifteen] = loadavg().map((value) => value.toFixed(2));
		const lines = [
			`Load ${one} ${five} ${fifteen} (1, 5, 15 min) on ${cpus().length} cores; up ${Math.floor(uptime() / 3600)} h`,
		];
		if (process.platform === "darwin") {
			const commandOptions = { timeout: 10_000, env: base };
			const [vm, pressure, swap] = await Promise.all([
				laneCommand("/usr/bin/vm_stat", [], commandOptions),
				laneCommand("/usr/bin/memory_pressure", ["-Q"], commandOptions),
				laneCommand("/usr/sbin/sysctl", ["-n", "vm.swapusage"], commandOptions),
			]);
			const memory = vm.status === 0 ? parseMacMemory(vm.stdout) : undefined;
			const freePercent =
				pressure.status === 0
					? pressure.stdout.match(
							/System-wide memory free percentage:\s*(\d+)%/,
						)?.[1]
					: undefined;
			lines.push(
				memory
					? `Memory ${gb(memory.freeBytes)} free, ${gb(memory.inactiveBytes)} inactive, ${gb(memory.speculativeBytes)} speculative; ${gb(memory.freeBytes + memory.inactiveBytes)} free + inactive, of ${gb(totalmem())}`
					: `Memory ${gb(freemem())} free of ${gb(totalmem())}`,
				admission(memory?.availableBytes),
				`macOS memory_pressure free percentage: ${freePercent === undefined ? "unknown" : `${freePercent}%`}`,
				`Swap ${swap.stdout.replace(/\s+/g, " ").trim() || "unknown"}`,
			);
		} else {
			const info = await readFile("/proc/meminfo", "utf8").catch(() => "");
			const kb = (name: string) =>
				Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(info)?.[1] ?? 0) *
				1024;
			const freeBytes = freemem();
			lines.push(
				`Memory ${gb(freeBytes)} free, ${gb(kb("MemAvailable"))} available, of ${gb(totalmem())}`,
				admission(freeBytes),
				`Swap used ${gb(kb("SwapTotal") - kb("SwapFree"))} of ${gb(kb("SwapTotal"))}`,
			);
		}
		const disk = await statfs(options.home ?? homedir()).catch(() => undefined);
		lines.push(
			disk
				? `Disk ${gb(disk.bavail * disk.bsize)} free of ${gb(disk.blocks * disk.bsize)} (home volume)`
				: "Disk unknown",
		);
		return lines.join("\n");
	}

	/** The commit each Tedix service reports on /health, against main. */
	async function deployedCommits(): Promise<string> {
		const api = new URL(resolveCliApiUrl(env.TEDIX_API_URL));
		const main = await mainCommit();
		const rows = await Promise.all(
			SERVICES.map(async (service) => {
				if (service !== "api" && !api.hostname.startsWith("api."))
					return `${service}: no address known for ${api.hostname}`;
				const url = new URL("/health", api);
				url.hostname = api.hostname.replace(/^api\./, `${service}.`);
				const health = await (options.fetch ?? fetch)(url, {
					signal: AbortSignal.timeout(10_000),
				})
					.then((response) => response.json())
					.catch(() => undefined);
				const sha =
					isRecord(health) && typeof health.deployedSha === "string"
						? health.deployedSha.toLowerCase()
						: undefined;
				if (!sha || !/^[0-9a-f]{7,40}$/.test(sha))
					return `${service}: ${url.host}/health named no deployed commit`;
				if (main.startsWith(sha))
					return `${service}: ${sha.slice(0, 10)}, main`;
				const ancestor = await git(["merge-base", "--is-ancestor", sha, main]);
				if (ancestor.status === 0) {
					const behind = await git(["rev-list", "--count", `${sha}..${main}`]);
					return `${service}: ${sha.slice(0, 10)}, ${behind.stdout.trim() || "some"} commits behind main`;
				}
				return `${service}: ${sha.slice(0, 10)}, ${ancestor.status === 1 ? "not on main" : "not in this machine's copy of main"}`;
			}),
		);
		return [`main: ${main.slice(0, 10)}`, ...rows].join("\n");
	}

	/** How many commits each Ship surface owes main, counted from its live deployed commit. */
	async function shipOwed(): Promise<string> {
		const shipRepo = shipReceiptsRepository(await repositoryName(), env);
		if (!shipRepo)
			throw new Error("No Ship repository is known for this checkout");
		const main = await mainCommit();
		const signal = AbortSignal.timeout(45_000);
		const api = async (path: string) => {
			signal.throwIfAborted();
			const result = await laneCommand("gh", ["api", path], {
				cwd: checkout,
				env: ghEnv,
				signal,
				timeout: 15_000,
				maxBuffer: 1024 * 1024,
			});
			if (result.status !== 0) throw failure("Ship plan lookup", result);
			return JSON.parse(result.stdout);
		};
		const [config, latest] = await Promise.all([
			readShipSurfaces(shipRepo, api),
			readLatestShipPlan(shipRepo, api, (path) =>
				ghApiBytes(path, { cwd: checkout, env: ghEnv, signal }),
			).catch(() => undefined),
		]);
		const health = new Map<string, Promise<unknown>>();
		const readHealth = (url: string) => {
			let read = health.get(url);
			if (!read) {
				read = (options.fetch ?? fetch)(url, {
					signal: AbortSignal.timeout(10_000),
				})
					.then((response) => response.json())
					.catch(() => undefined);
				health.set(url, read);
			}
			return read;
		};
		const logs = new Map<
			string,
			Promise<
				{ commits: ReturnType<typeof parseCommitFiles> } | { note: string }
			>
		>();
		const commitsSince = (deployed: string) => {
			let read = logs.get(deployed);
			if (!read) {
				read = (async () => {
					const ancestor = await git([
						"merge-base",
						"--is-ancestor",
						deployed,
						main,
					]);
					if (ancestor.status !== 0)
						return {
							note:
								ancestor.status === 1
									? "is not on main"
									: "is not in this machine's copy of main",
						};
					const log = await git(
						[...COMMIT_FILES_LOG_ARGS, `${deployed}..${main}`],
						30_000,
						64 * 1024 * 1024,
					);
					if (log.status !== 0) throw failure("Counting owed commits", log);
					return { commits: parseCommitFiles(log.stdout) };
				})();
				logs.set(deployed, read);
			}
			return read;
		};
		const rows = await Promise.all(
			Object.entries(config.surfaces).map(
				async ([surface, entry]): Promise<LiveShipOwed> => {
					let raw: string | undefined;
					let source: string | undefined;
					if (entry.health) {
						const body = await readHealth(entry.health);
						const value = isRecord(body)
							? body[entry.shaField ?? "deployedSha"]
							: undefined;
						if (typeof value === "string" && /^[0-9a-f]{40}$/i.test(value)) {
							raw = value.toLowerCase();
							source = "/health";
						}
					}
					if (!raw) {
						const planned = latest?.plan.lags.find(
							(lag) => lag.surface === surface,
						)?.deployedSha;
						if (planned && /^[0-9a-f]{40}$/.test(planned)) {
							raw = planned;
							source = "the newest Ship plan";
						}
					}
					if (!raw)
						return { surface, note: "Its deployed commit could not be read." };
					const deployed = publicDeployedSha(raw, config.bootstrap);
					const since = await commitsSince(deployed);
					if ("note" in since)
						return {
							surface,
							deployedSha: raw,
							source,
							note: `The deployed commit ${since.note}.`,
						};
					return {
						surface,
						deployedSha: raw,
						source,
						owed: owedCommits(since.commits, entry.paths).length,
					};
				},
			),
		);
		return formatLiveShipOwed(main, rows, latest);
	}

	const home = machineHome({
		home: options.home ?? homedir(),
		configDir: options.configDir,
	});
	const workspaces = machineWorkspaces({
		checkout,
		configDir: options.configDir,
		mainCommit,
		home: options.home ?? homedir(),
		env: options.env,
		approvedFolders: options.approvedFolders,
	});
	const numbered = (lines: string[], input: MachineToolInput) => {
		if (lines.at(-1) === "") lines.pop();
		const start = Number(input.startLine ?? 1);
		const end = Math.min(
			Number(input.endLine ?? Number.POSITIVE_INFINITY),
			start + FILE_LINE_LIMIT - 1,
			lines.length,
		);
		return `lines ${start}-${end} of ${lines.length}\n${lines
			.slice(start - 1, end)
			.map((line, index) => `${start + index}\t${line}`)
			.join("\n")}`;
	};

	return {
		...(options.write
			? {
					...workspaces.handlers,
					async clean_storage() {
						const report = await cleanStorage(env, options.configDir);
						if (report.errors.length)
							throw new Error(
								`Storage cleanup reclaimed ${report.reclaimedBytes} bytes and reported errors: ${report.errors.join("; ")}`,
							);
						return JSON.stringify(report);
					},
					list_folder: (input: MachineToolInput) =>
						home.listFolder(String(input.path)),
					...(supportsMachineImageRead
						? {
								read_image: (input: MachineToolInput) =>
									home.readImage(String(input.path)),
							}
						: {}),
				}
			: {}),
		async read_file(input) {
			const path = String(input.path);
			if (input.folder !== undefined) {
				if (!options.write) throw new Error("Machine folder access is off");
				const file = await workspaces.approvedFilePath(
					String(input.folder),
					path,
				);
				const contents = await readFile(file, "utf8");
				if (contents.includes("\0"))
					throw new Error(`${path} is not a text file`);
				return `${path} in folder ${input.folder}, ${numbered(contents.split("\n"), input)}`;
			}
			if (isMachineHomePath(path)) {
				if (!options.write)
					throw new Error(
						"This machine reads only its repository; its owner has not switched on the tools that reach further",
					);
				return `${path}, ${numbered((await home.readText(path)).split("\n"), input)}`;
			}
			if (input.workspace !== undefined) {
				// The file as the workspace has it now, committed or not.
				const text = await readFile(
					await workspaces.filePath(String(input.workspace), path),
					"utf8",
				).catch(() => {
					throw new Error(`No such file in the workspace: ${path}`);
				});
				if (text.includes("\0")) throw new Error(`${path} is not a text file`);
				return `${path} in workspace ${input.workspace}, ${numbered(text.split("\n"), input)}`;
			}
			const commit = await mainCommit();
			const listed = await git(["ls-tree", "-z", commit, "--", path]);
			if (listed.status !== 0) throw failure("Reading the file", listed);
			const entry = listed.stdout
				.split("\0")
				.map((line) => /^(\d+) (\w+) [0-9a-f]+\t([\s\S]*)$/.exec(line))
				.find((match) => match?.[3] === path);
			if (!entry) throw new Error(`No such file on main: ${path}`);
			// A link could point out of the checkout; it is never followed.
			if (entry[1] === "120000")
				throw new Error(`${path} is a link; links are not followed`);
			if (entry[2] !== "blob") throw new Error(`${path} is not a file`);
			const shown = await git(["show", `${commit}:${path}`]);
			if (shown.status !== 0) throw failure("Reading the file", shown);
			if (shown.stdout.includes("\0"))
				throw new Error(`${path} is not a text file`);
			return `${path} at ${commit.slice(0, 9)}, ${numbered(shown.stdout.split("\n"), input)}`;
		},

		async find_files(input) {
			const folder =
				input.workspace === undefined
					? undefined
					: await workspaces.folder(String(input.workspace));
			const prefix =
				input.pathPrefix === undefined ? [] : [String(input.pathPrefix)];
			const listed = folder
				? await laneCommand(
						"git",
						[
							"-C",
							folder,
							"ls-files",
							"-z",
							"--cached",
							"--others",
							"--exclude-standard",
							"--",
							...prefix,
						],
						{ timeout: 20_000, maxBuffer: 16 * 1024 * 1024, env: gitEnv },
					)
				: await git([
						"ls-tree",
						"-r",
						"-z",
						"--name-only",
						await mainCommit(),
						"--",
						...prefix,
					]);
			if (listed.status !== 0) throw failure("Finding files by name", listed);
			const pattern = new Bun.Glob(String(input.pattern));
			const max = Number(input.maxResults ?? 50);
			const matches: string[] = [];
			for (const path of new Set(listed.stdout.split("\0"))) {
				if (!path || !pattern.match(basename(path))) continue;
				if (
					folder &&
					!(await lstat(join(folder, path)).catch(() => undefined))?.isFile()
				)
					continue;
				if (matches.length === max)
					return `${matches.join("\n")}\n[showing the first ${max} matches; there are more]`;
				matches.push(path);
			}
			return matches.join("\n") || "No matches";
		},

		async search_code(input) {
			// A workspace is searched as its files are now, new files included.
			const folder =
				input.workspace === undefined
					? undefined
					: await workspaces.folder(String(input.workspace));
			const commit = folder ? "" : await mainCommit();
			const max = Number(input.maxResults ?? 50);
			const grep = (mode: "-E" | "-F") =>
				laneCommand(
					"git",
					[
						"-C",
						folder ?? checkout,
						"grep",
						"-n",
						"-I",
						"--no-color",
						...(folder ? ["--untracked"] : []),
						mode,
						"-e",
						String(input.pattern),
						...(folder ? [] : [commit]),
						"--",
						...(input.pathPrefix === undefined
							? []
							: [String(input.pathPrefix)]),
					],
					{ timeout: 20_000, maxBuffer: 4 * 1024 * 1024, env: gitEnv },
				);
			let found = await grep("-E");
			// A pattern that is not a valid expression is searched as plain text.
			if (!found.error && (found.status ?? 2) > 1) found = await grep("-F");
			if (found.status === 1 && !found.stdout) return "No matches";
			if (found.status !== 0 && !overflowed(found))
				throw failure("Searching the code", found);
			const lines = found.stdout.split("\n").filter(Boolean);
			const shown = lines.slice(0, max).map((line) => {
				const from = folder ? 0 : commit.length + 1;
				return line.slice(from, from + LINE_LIMIT);
			});
			return `${shown.join("\n")}${lines.length > max || overflowed(found) ? `\n[showing the first ${shown.length} matches; there are more]` : ""}`;
		},

		async list_commits(input) {
			const main = await mainCommit();
			const head =
				input.headSha === undefined
					? main
					: await resolveCommit(String(input.headSha), "head");
			const range =
				input.baseSha === undefined
					? head
					: `${await resolveCommit(String(input.baseSha), "base")}..${head}`;
			if (input.baseSha !== undefined) {
				const shallow = await git(["rev-parse", "--is-shallow-repository"]);
				if (shallow.status !== 0) throw failure("Checking history", shallow);
				if (shallow.stdout.trim() === "true") {
					const roots = await git([
						"rev-list",
						"--max-parents=0",
						"--max-count=1",
						range,
					]);
					if (roots.status !== 0) throw failure("Checking the range", roots);
					if (roots.stdout.trim())
						throw new Error(
							"This machine's shallow history cannot verify the full commit range",
						);
				}
			}
			const log = await git([
				"log",
				"--no-color",
				...(input.baseSha === undefined ? [] : ["--full-history"]),
				"-n",
				String(input.limit ?? 20),
				"--format=%h %cI %s",
				range,
				"--",
				...(input.path === undefined ? [] : [String(input.path)]),
			]);
			if (log.status !== 0) throw failure("Listing commits", log);
			return log.stdout.trim() || "No commits";
		},

		async read_commit(input) {
			await mainCommit();
			const shown = await git(
				[
					"show",
					"--no-color",
					"--no-ext-diff",
					"--no-textconv",
					"--stat",
					"--patch",
					"--format=commit %H%nDate: %cI%n%n%B",
					`${String(input.sha).toLowerCase()}^{commit}`,
					"--",
				],
				20_000,
				4 * 1024 * 1024,
			);
			if (shown.status !== 0 && !overflowed(shown))
				throw failure("Reading the commit", shown);
			return shown.stdout;
		},

		async read_ci_runs(input) {
			const repo = await repositoryName();
			let selector = ["--branch", "main"];
			if (input.sha !== undefined) {
				await mainCommit();
				// CI is asked by full commit id.
				const full = await git([
					"rev-parse",
					"--verify",
					"--quiet",
					`${String(input.sha).toLowerCase()}^{commit}`,
				]);
				selector = [
					"--commit",
					full.status === 0 ? full.stdout.trim() : String(input.sha),
				];
			}
			const listed = await gh([
				"run",
				"list",
				"--repo",
				repo,
				"--limit",
				String(input.limit ?? 5),
				"--json",
				CI_RUN_FIELDS,
				...selector,
			]);
			if (listed.status !== 0) throw failure("Reading CI runs", listed);
			const runs: unknown = parseJson(listed.stdout);
			if (!Array.isArray(runs) || !runs.length) return "No CI runs";
			// The job log tool needs a job id, so a failed run names its failed jobs.
			const rows = await Promise.all(
				runs.filter(isRecord).map(async (row) => {
					if (row.conclusion !== "failure") return row;
					const viewed = parseJson(
						(
							await gh([
								"run",
								"view",
								String(row.databaseId),
								"--repo",
								repo,
								"--json",
								"jobs",
							])
						).stdout,
					);
					const jobs = isRecord(viewed) ? viewed.jobs : undefined;
					return {
						...row,
						failedJobs: (Array.isArray(jobs) ? jobs : []).flatMap((job) =>
							isRecord(job) && job.conclusion === "failure"
								? [{ jobId: String(job.databaseId), name: job.name }]
								: [],
						),
					};
				}),
			);
			return rows.map((row) => JSON.stringify(row)).join("\n");
		},

		async read_ci_job_log(input) {
			const args = [
				"api",
				`repos/${await repositoryName()}/actions/jobs/${input.jobId}/logs`,
			];
			// Newer versions hold back a log with colour codes unless told
			// otherwise; older ones do not know the option.
			let log = await gh([...args, "--allow-escape-sequences"], 45_000);
			if (log.status !== 0 && /unknown flag/i.test(log.stderr))
				log = await gh(args, 45_000);
			if (log.status !== 0 && !overflowed(log))
				throw failure("Reading the job log", log);
			const lines = log.stdout
				.split("\n")
				.map((line) =>
					line
						// oxlint-disable-next-line no-control-regex -- strips colour codes
						.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
						.replace(/^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z /, "")
						.trimEnd(),
				)
				.filter(Boolean);
			if (typeof input.contains === "string") {
				const needle = input.contains;
				const matches = lines.filter((line) => line.includes(needle));
				const shown = matches.slice(-30);
				const extent = overflowed(log) ? "partial log" : "log";
				return [
					`${matches.length} matching lines in the ${extent}; showing the last ${shown.length}`,
					...shown.map((line) => {
						const start = Math.max(0, line.indexOf(needle) - 120);
						return line.slice(start, start + 500);
					}),
				].join("\n");
			}
			const failures = lines.filter((line) => FAILURE_LINE.test(line));
			const shown = failures.length ? failures : lines.slice(-30);
			return `${
				failures.length
					? `${failures.length} failure lines of ${lines.length} log lines`
					: `No failure lines in ${lines.length} log lines; the last ${shown.length}:`
			}\n${shown.map((line) => line.slice(0, 500)).join("\n")}`;
		},

		async dispatch_work_item({ workItemId, projectId, executor }) {
			const duties = readRunnerDuties(options.env ?? process.env);
			const coordinated = runnersForWork(
				duties,
				options.organization!,
				String(projectId),
			)
				.filter((duty) => duty.coordinated)
				.map((duty) => duty.executor);
			if (
				await requestLocalDispatch({
					dispatchersDirectory: join(options.configDir, "dispatchers"),
					duties,
					organization: options.organization!,
					projectId: String(projectId),
					executors:
						executor === "any-local"
							? ["any-local", ...coordinated]
							: [String(executor), "any-local"],
					workItemId: String(workItemId),
				})
			)
				return "Dispatcher notified";
			throw new Error("No matching dispatcher is listening on this machine");
		},

		read_runner_state: (input) =>
			readRunnerState({ configDir: options.configDir, env }, input),

		read_health: machineHealth,

		read_deployed_commits: deployedCommits,
		read_ship_owed: shipOwed,
		async read_storage() {
			const [report, runFolders] = await Promise.all([
				readStorage(env, options.configDir),
				runFolderUsage(),
			]);
			return JSON.stringify({ ...report, runFolders });
		},

		async run_local_chat_turn(input, context) {
			return answerChatTurnWithLocalModel(
				{
					system: String(input.system),
					prompt: String(input.prompt),
					server: String(input.server),
					model: String(input.model),
				},
				{
					env: options.env,
					signal: context?.signal,
					onText: context?.onChatText,
				},
			);
		},

		async run_chat_turn(input, context) {
			return answerChatTurnWithClaude(
				{ system: String(input.system), prompt: String(input.prompt) },
				{ env: options.env ?? process.env, signal: context?.signal },
			);
		},
	};
}
