import { isRecord } from "@tedix/api-contract/utils/is-record";
import { readWorkspaceCredentials } from "./credential-store";
import { resolveCliSelectors } from "./organization-target";
import { parseOptions } from "./options";
import { resolveCliApiUrl } from "./workspace-resolver";
import { gitOutput, gitSucceeds } from "./lane-git";
import { checkoutRepository, mainLaneCommits } from "./lane-landing";
import {
	ghApiBytes,
	readCertifiedShipPlan,
	shipReceiptsRepository,
	shipWorkflowId,
} from "./ship-plan";
import { FullSha, type Deployment } from "./lane-deployment-schema";
import {
	deployedApps,
	deploymentPaths,
	releaseSurfaces,
	serviceProbePath,
	shipSurfaceNames,
	type DeployedApp,
} from "./lane-deployed-apps";
import {
	ghApiJson,
	isSurfaceCertifiedNotOwed,
	planOwesCommits,
	shipDeployments,
} from "./lane-ship-deployments";

export async function landedDeployments(
	repo: string,
	commits: string[],
	repository: string | undefined,
	scope: string[],
	readHealth: (url: string, options: RequestInit) => Promise<Response> = fetch,
	api: (path: string) => Promise<unknown> = ghApiJson,
	readApiBytes: (path: string) => Promise<Uint8Array> = ghApiBytes,
): Promise<Deployment[]> {
	// Commits named for another repository under the same GitHub owner are
	// proven there: target-main ancestry plus its latest successful Ship run,
	// never the product checkout or the product health revision.
	const source = await checkoutRepository(repo);
	if (repository && repository !== source) {
		if (!source)
			throw new Error("Repository proof requires the checkout's GitHub origin");
		if (
			repository.split("/")[0]!.toLowerCase() !==
			source.split("/")[0]!.toLowerCase()
		)
			throw new Error("Repository proof must target an allowed GitHub owner");
		const workflowId = await shipWorkflowId(repository, api);
		if (workflowId === undefined)
			throw new Error(`${repository} has no Ship workflow`);
		return shipDeployments(repository, commits, workflowId, api);
	}
	if ((await mainLaneCommits(repo, commits)).length !== commits.length)
		throw new Error("A commit is no longer on origin/main");
	const targets = new Map<
		string,
		{ services: DeployedApp[]; commits: string[] }
	>(
		process.env.TEDIX_LANE_VERIFY_HEALTH_URLS?.split(/\s+/)
			.filter(Boolean)
			.map((url) => [url, { services: [], commits }]),
	);
	let bases: Record<DeployedApp, string> | undefined;
	if (!targets.size) {
		const { options } = parseOptions(scope);
		// Dispatcher owner calls use the workspace login and strip agent credentials.
		const workspaceUrl = options.urlExplicit
			? undefined
			: readWorkspaceCredentials(resolveCliSelectors(options).workspace)
					?.mcpUrl;
		bases = {
			api: resolveCliApiUrl(),
			os: process.env.TEDIX_OS_URL || "https://os.tedix.dev",
			builder: process.env.TEDIX_BUILDER_URL || "https://builder.tedix.dev",
			mcp: workspaceUrl ?? options.url,
			tedi: "https://tedi.tedix.dev",
			cms: "https://tedix.dev",
			desktop: "https://downloads.tedix.dev",
			cli: "https://downloads.tedix.dev",
		};
		const paths = deploymentPaths(repo);
		for (const commit of commits) {
			const changed = (
				await gitOutput(repo, [
					"diff-tree",
					"--root",
					"--first-parent",
					"-m",
					"--no-commit-id",
					"--name-only",
					"-r",
					"--no-renames",
					"-z",
					commit,
				])
			)
				.split("\0")
				.filter(Boolean);
			for (const service of Object.keys(deployedApps) as DeployedApp[]) {
				const released = releaseSurfaces.has(service);
				if (
					!changed.some(
						(path) =>
							(!released &&
								([
									"package.json",
									"bun.lock",
									"bun.lockb",
									"bunfig.toml",
								].includes(path) ||
									path.startsWith("patches/"))) ||
							(released
								? path.startsWith(`${deployedApps[service]}/`)
								: [...paths.get(service)!].some((prefix) =>
										path.startsWith(prefix),
									)),
					)
				)
					continue;
				const url = new URL(serviceProbePath(service), bases[service]).href;
				const existing = targets.get(url);
				if (existing) {
					if (!existing.services.includes(service))
						existing.services.push(service);
					if (!existing.commits.includes(commit)) existing.commits.push(commit);
				} else {
					targets.set(url, { services: [service], commits: [commit] });
				}
			}
		}
		if (!targets.size && source) {
			const workflowId = await shipWorkflowId(source, api);
			if (workflowId !== undefined)
				return shipDeployments(source, commits, workflowId, api);
		}
	}
	const checkTarget = async (
		url: string,
		services: DeployedApp[],
		serviceCommits: string[],
	): Promise<
		| { ok: true; url: string; services: DeployedApp[]; sha: string }
		| {
				ok: false;
				url: string;
				services: DeployedApp[];
				sha: string;
				commits: string[];
				error: Error;
		  }
	> => {
		const response = await readHealth(url, {
			cache: "no-store",
			redirect: "error",
			signal: AbortSignal.timeout(5_000),
		});
		const body: unknown = response.ok ? await response.json() : null;
		const field = new URL(url).pathname.endsWith("/latest.json")
			? "sourceSha"
			: "deployedSha";
		const sha = FullSha.safeParse(isRecord(body) ? body[field] : undefined);
		if (!sha.success) throw new Error(`${url} did not report a full ${field}`);
		if (!(await gitSucceeds(repo, ["cat-file", "-e", `${sha.data}^{commit}`])))
			throw new Error(
				`${url} reports deployed commit ${sha.data}, which is missing from the product checkout after fetching origin/main`,
			);
		for (const commit of serviceCommits) {
			const contains = await gitSucceeds(repo, [
				"merge-base",
				"--is-ancestor",
				commit,
				sha.data,
			]);
			if (!contains)
				return {
					ok: false,
					url,
					services,
					sha: sha.data,
					commits: serviceCommits,
					error: new Error(
						`${url} reports ${sha.data}, which does not prove deployment of ${commit}`,
					),
				};
		}
		return { ok: true, url, services, sha: sha.data };
	};
	// A selected product target must prove its own deployment or publication.
	// Ship is only an alternative above, when no product target was selected,
	// or below when a certified Ship plan proves an inferred Worker surface
	// did not owe a deploy for these commits.
	const checked = await Promise.all(
		[...targets].map(([url, target]) =>
			checkTarget(url, target.services, target.commits),
		),
	);
	const passed = checked.filter((item) => item.ok);
	const lagging = checked.filter((item) => !item.ok);
	if (!lagging.length) return passed.map(({ url, sha }) => ({ url, sha }));

	const shipRepo = shipReceiptsRepository(source);
	if (
		!shipRepo ||
		!bases ||
		lagging.some(
			(item) =>
				item.services.length === 0 ||
				item.services.some((service) => !shipSurfaceNames[service]),
		)
	)
		throw lagging[0]!.error;

	const laggingCommits = [...new Set(lagging.flatMap((item) => item.commits))];
	const receipt = await readCertifiedShipPlan(
		repo,
		shipRepo,
		laggingCommits,
		api,
		readApiBytes,
	);
	if ("reason" in receipt)
		throw new Error(
			`${lagging[0]!.error.message} (certified Ship receipt inconclusive: ${receipt.reason})`,
		);

	for (const item of lagging) {
		for (const service of item.services) {
			const surfaceName = shipSurfaceNames[service];
			if (!surfaceName) throw item.error;
			const matches = receipt.plan.lags.filter(
				(lag) => lag.surface === surfaceName,
			);
			if (matches.length !== 1)
				throw new Error(
					`${item.error.message} (certified Ship plan missing surface ${surfaceName})`,
				);
			const skipped = await isSurfaceCertifiedNotOwed(
				repo,
				receipt.plan.head,
				matches[0]!,
				item.sha,
			);
			if (!skipped) throw item.error;
		}
	}

	// Ensure no other Ship-managed surface that Ship marked as owed for these
	// commits was missed by package-dependency inference.
	const checkedServices = new Set(checked.flatMap((item) => item.services));
	const extraDeployments: Deployment[] = [];
	for (const service of Object.keys(deployedApps) as DeployedApp[]) {
		if (checkedServices.has(service)) continue;
		const surfaceName = shipSurfaceNames[service];
		if (!surfaceName) continue;
		const matches = receipt.plan.lags.filter(
			(lag) => lag.surface === surfaceName,
		);
		if (matches.length !== 1 || !planOwesCommits(matches[0]!, commits))
			continue;
		const url = new URL(serviceProbePath(service), bases[service]).href;
		const extra = await checkTarget(url, [service], commits);
		if (!extra.ok) throw extra.error;
		extraDeployments.push({ url: extra.url, sha: extra.sha });
	}

	const verified = [
		...passed.map(({ url, sha }) => ({ url, sha })),
		...extraDeployments,
	];
	return verified.length
		? verified
		: [{ url: receipt.runUrl, sha: receipt.plan.head }];
}
