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
const SHIP_READ_MS = 3_500;
const SHIP_COLD_WAIT_MS = 1_000;
const SHIP_REFRESH_INTERVAL_MS = 60_000;
const SHIP_CACHE_MAX_AGE_MS = 10 * 60_000;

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

	async function loadShipMetadata() {
		const shipRepo = shipReceiptsRepository(
			await repositoryName(AbortSignal.timeout(2_000)),
			env,
		);
		if (!shipRepo)
			throw new Error("No Ship repository is known for this checkout");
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
		return { shipRepo, api, signal };
	}
	let surfaces:
		| { value: Awaited<ReturnType<typeof readShipSurfaces>>; readAt: number }
		| undefined;
	let plan:
		| { value: Awaited<ReturnType<typeof readLatestShipPlan>>; readAt: number }
		| undefined;
	let surfacesRefresh: Promise<void> | undefined;
	let refresh: Promise<unknown> | undefined;
	let refreshStartedAt = Number.NEGATIVE_INFINITY;
	async function shipMetadata() {
		if (!refresh && Date.now() - refreshStartedAt >= SHIP_REFRESH_INTERVAL_MS) {
			refreshStartedAt = Date.now();
			const source = loadShipMetadata();
			surfacesRefresh = source
				.then(async ({ shipRepo, api }) => {
					surfaces = {
						value: await readShipSurfaces(shipRepo, api),
						readAt: Date.now(),
					};
				})
				.catch(() => {
					// Keep the previous snapshot until it ages out.
				});
			const planRefresh = source.then(async ({ shipRepo, api, signal }) => {
				const value = await readLatestShipPlan(shipRepo, api, (path) =>
					ghApiBytes(path, { cwd: checkout, env: ghEnv, signal }),
				);
				if (value) plan = { value, readAt: Date.now() };
			});
			refresh = Promise.allSettled([surfacesRefresh, planRefresh]).finally(
				() => {
					refresh = undefined;
					surfacesRefresh = undefined;
				},
			);
		}
		const fresh = (snapshot: { readAt: number } | undefined) =>
			snapshot !== undefined &&
			Date.now() - snapshot.readAt < SHIP_CACHE_MAX_AGE_MS;
		if (!fresh(surfaces) && surfacesRefresh) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([
				surfacesRefresh,
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, SHIP_COLD_WAIT_MS);
				}),
			]).finally(() => clearTimeout(timer));
		}
		if (surfaces && fresh(surfaces))
			return {
				config: surfaces.value,
				readAt: surfaces.readAt,
				latest: fresh(plan) ? plan?.value : undefined,
			};
	}

	/** Count against local main while Ship metadata refreshes separately. */
	async function shipOwed(): Promise<string> {
		const signal = AbortSignal.timeout(SHIP_READ_MS);
		const [snapshot, main] = await Promise.all([
			shipMetadata(),
			mainCommit({ waitForFetch: false, signal }),
		]);
		if (!snapshot)
			return `Ship owed is unavailable for machine main ${main}: no recent Ship metadata is cached. Check again after the cache refresh.`;
		const { config, latest, readAt } = snapshot;
		const health = new Map<string, Promise<unknown>>();
		const readHealth = (url: string) => {
			let read = health.get(url);
			if (!read) {
				read = (options.fetch ?? fetch)(url, {
					signal: AbortSignal.any([signal, AbortSignal.timeout(1_000)]),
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
					if (signal.aborted)
						return { note: "could not be checked within the scan budget" };
					if (deployed === main) return { commits: [] };
					const ancestor = await git(
						["merge-base", "--is-ancestor", deployed, main],
						{ signal },
					);
					if (ancestor.status !== 0)
						return {
							note: signal.aborted
								? "could not be checked within the scan budget"
								: ancestor.status === 1
									? "is not on main"
									: "is not in this machine's copy of main",
						};
					const log = await git(
						[...COMMIT_FILES_LOG_ARGS, `${deployed}..${main}`],
						{ signal, maxBuffer: 2 * 1024 * 1024 },
					);
					if (log.status !== 0)
						return {
							note: `could not be counted: ${failure("Git scan", log).message}`,
						};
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
							source = "the cached Ship plan";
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
		return `${formatLiveShipOwed(main, rows, latest)}\nShip surfaces fetched at ${new Date(readAt).toISOString()} (UTC).`;
	}

	return { read_deployed_commits: deployedCommits, read_ship_owed: shipOwed };
}
