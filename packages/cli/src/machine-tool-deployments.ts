import { isRecord } from "@tedix/api-contract/utils/is-record";
import { failure, type machineToolCommands } from "./machine-tool-commands";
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
import { resolveCliApiUrl } from "./workspace-resolver";

const SERVICES = ["api", "mcp", "os"] as const;

export function machineDeploymentTools(
	{
		git,
		gh,
		ghEnv,
		mainCommit,
		repositoryName,
	}: ReturnType<typeof machineToolCommands>,
	options: { checkout: string; fetch?: typeof fetch },
	env: NodeJS.ProcessEnv,
) {
	const { checkout } = options;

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
			const result = await gh(["api", path], {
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
						{ timeout: 30_000, maxBuffer: 64 * 1024 * 1024 },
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
						if (planned && /^[0-9a-f]{40}$/i.test(planned)) {
							raw = planned.toLowerCase();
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

	return { read_deployed_commits: deployedCommits, read_ship_owed: shipOwed };
}
