import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { recordRevisionServedAtHandIn } from "./live-review-revision";
import { observeRepositoryEvent } from "./repository-observer";
import { repairPathsAllowed } from "./repository-observer-repair";

it("allows repairs only within the configured path globs", () => {
	expect(repairPathsAllowed(["docs/public/a.md"], ["docs/**/*.md"])).toBe(true);
	expect(repairPathsAllowed(["apps/api/src/a.ts"], ["docs/**/*.md"])).toBe(
		false,
	);
});

it("rejects unsafe repair paths even with a broad allowlist", () => {
	for (const path of [
		"../docs/a.md",
		"/docs/a.md",
		"docs/../a.md",
		".env",
		".env.local",
		".dev.vars",
		"secrets/token",
		"configuration/production-overlay.json",
		"apps/api/wrangler.jsonc",
		"apps/os/cloudflare.config.ts",
		".github/workflows/deploy.yml",
		"packages/db/drizzle/change/migration.sql",
		"config/private.pem",
	])
		expect(repairPathsAllowed([path], ["**"]), path).toBe(false);
});

const recoveryDeps = vi.hoisted(() => ({
	settleShip: vi.fn(async (..._args: unknown[]) => [] as unknown[]),
	failedCommits: vi.fn(async (): Promise<string[]> => []),
	deployBlocks: vi.fn(
		async (
			_db: unknown,
			_orgId: string,
			_surface: string,
			_servingRevision?: boolean,
		): Promise<string[]> => [],
	),
	releaseBlocks: vi.fn(async (..._args: unknown[]) => {}),
	liveReviews: vi.fn(async () => new Map<string, Set<string>>()),
	recordRevision: vi.fn(async (..._args: unknown[]) => {}),
	pushPage: vi.fn(async (): Promise<unknown[]> => []),
	policy: vi.fn(async (): Promise<unknown> => null),
}));
const coreCopyHealthUrl = "https://copy.example.workers.dev/healthz";
vi.mock("@tedix/db/queries/projects/crud", () => ({
	getProjectByIdForOrganization: async () => ({
		id: "project-example",
		status: "active",
		metadata: {
			repositoryObserver: {
				repository: "example/repo",
				branch: "main",
				coreCopyHealthUrl,
				shipRepository: "example/ops",
				ownerTediId: "00000000-0000-4000-8000-000000000001",
				escalationUserId: "user-example",
				instructions:
					"Read the current repository and report verified evidence.",
			},
		},
	}),
}));
vi.mock("@tedix/db/queries/work-items/deploy-blocks", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/work-items/deploy-blocks")
	>()),
	listOpenLiveReviewCommits: recoveryDeps.liveReviews,
	recordLiveReviewRevision: recoveryDeps.recordRevision,
	listOpenWorkDeployBlockCommits: recoveryDeps.deployBlocks,
	releaseWorkDeployBlocks: recoveryDeps.releaseBlocks,
}));
vi.mock("@tedix/db/queries/repository-observations", () => ({
	getRepositoryObservation: async () => null,
}));
vi.mock("@tedix/db/queries/repository-observer-settlement", () => ({
	listOpenShipFailureCommits: recoveryDeps.failedCommits,
	settleRecoveredRepositoryShipObservations: recoveryDeps.settleShip,
}));
vi.mock("@tedix/db/queries/repository-push-observations", () => ({
	listRepositoryPushObservations: recoveryDeps.pushPage,
}));
vi.mock("@tedix/db/queries/git-commit-aliases", () => ({
	createCommitResolver: () => ({
		resolveMany: async () => {},
		canonicalCommit: async (sha: string) => sha,
	}),
}));
vi.mock("../kernel/request-policy", () => ({
	readKernelRequestPolicy: recoveryDeps.policy,
}));
vi.mock("../kernel/request-target-readers", () => ({
	repositoryTargetGithubToken: async (
		_context: unknown,
		_orgId: string,
		target: { connectionInstanceId?: string },
	) => target.connectionInstanceId ?? null,
}));

beforeEach(() => {
	vi.clearAllMocks();
	recoveryDeps.deployBlocks.mockResolvedValue([]);
	recoveryDeps.policy.mockResolvedValue(null);
	recoveryDeps.failedCommits.mockResolvedValue([]);
	recoveryDeps.liveReviews.mockResolvedValue(new Map());
	vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
});

afterEach(() => {
	vi.unstubAllGlobals();
});

const observerContext = {
	db: {},
	env: {
		GIT_SHA: "1".repeat(40),
		OS_URL: "https://os.example",
		TEDI_SERVICE: {
			fetch: async () => Response.json({ deployedSha: "a".repeat(40) }),
		},
	},
} as unknown as Parameters<typeof observeRepositoryEvent>[0];
const sha = (n: number) => n.toString(16).padStart(40, "0");

function observe(
	event: Partial<Parameters<typeof observeRepositoryEvent>[2]> = {},
	verifiedGithubWorkflow = true,
) {
	return observeRepositoryEvent(
		observerContext,
		"org-example",
		{
			projectId: "project-example",
			repository: "example/repo",
			branch: "main",
			sha: "a".repeat(40),
			kind: "ship_green",
			surface: "api",
			paths: [],
			commands: "",
			summary: "Deployed",
			evidenceUrl: "https://github.com/example/repo/actions/runs/111",
			...event,
		},
		{ verifiedGithubWorkflow },
	);
}

it.each(["ship_green", "release_check"] as const)(
	"checks each named wait against its own serving revision on %s",
	async (kind) => {
		const target = "a".repeat(40);
		const osHead = "b".repeat(40);
		recoveryDeps.deployBlocks.mockImplementation(
			async (_db, _org, _surface, servingRevision) =>
				servingRevision ? [target] : [],
		);
		vi.stubGlobal("fetch", async (url: string) => {
			if (url === "https://os.example/version.json")
				return Response.json({ sha: osHead });
			return Response.json(
				url.includes(`/compare/${target}...${osHead}?`)
					? { status: "ahead", merge_base_commit: { sha: target } }
					: { status: "behind" },
			);
		});
		await observe({ kind, surface: "all", sha: target });
		expect(
			recoveryDeps.releaseBlocks.mock.calls.map(([, release]) => release),
		).toEqual([
			expect.objectContaining({
				surface: "os",
				servingRevision: true,
				servingSha: osHead,
				liveReviewsOnly: kind === "release_check",
				liveCommits: [target],
			}),
			expect.objectContaining({
				surface: "tedi",
				servingRevision: true,
				liveCommits: [target],
			}),
		]);
	},
);

it("records the newer revision for a running live Check with no open wait", async () => {
	const landed = "a".repeat(40);
	const osHead = "b".repeat(40);
	recoveryDeps.liveReviews.mockResolvedValue(
		new Map([["os", new Set([landed])]]),
	);
	let status = "ahead";
	vi.stubGlobal("fetch", async (url: string) =>
		Response.json(
			url === "https://os.example/version.json"
				? { sha: osHead }
				: { status, merge_base_commit: { sha: landed } },
		),
	);
	await observe({ kind: "release_check", surface: "all" });
	status = "diverged";
	await observe({ kind: "ship_green", surface: "os" });
	const recorded = { surface: "os", sha: osHead, repository: "example/repo" };
	expect(
		recoveryDeps.recordRevision.mock.calls.map(([, revision]) => revision),
	).toEqual([
		expect.objectContaining({ ...recorded, liveCommits: [landed] }),
		expect.objectContaining({ ...recorded, liveCommits: [] }),
	]);
	expect(recoveryDeps.releaseBlocks).not.toHaveBeenCalled();
});

it("proves a revision at hand-in only when the surface serves it", async () => {
	const landed = "a".repeat(40);
	const osHead = "b".repeat(40);
	const compared: string[] = [];
	vi.stubGlobal("fetch", async (url: string) => {
		if (url === "https://os.example/version.json")
			return Response.json({ sha: osHead });
		compared.push(url);
		return Response.json({
			status: "ahead",
			merge_base_commit: { sha: landed },
		});
	});
	const version = `commits ${landed}`;
	const check = {
		id: "check",
		orgId: "org-example",
		metadata: {
			liveReviewSurface: "os",
			liveReviewVersion: version,
			liveReviewReceipt: {
				surface: "os",
				sha: landed,
				at: "2026-10-01T00:00:00.000Z",
			},
			// The opening receipt names no repository; a later report does.
			liveReviewRevisions: [
				{
					surface: "os",
					sha: "d".repeat(40),
					at: "2026-10-01T00:02:00.000Z",
					repository: "example/repo",
					contains: false,
				},
			],
		},
	} as unknown as Parameters<typeof recordRevisionServedAtHandIn>[1];
	const handIn = (sha: string) =>
		recordRevisionServedAtHandIn(
			observerContext,
			check,
			"2026-10-01T00:01:00.000Z",
			{
				outcome: "review_verdict",
				verdict: "pass",
				coversVersion: version,
				evidence: `Live ${sha}; Action: opened Work; Observed: rows shown`,
			},
		);
	await handIn("c".repeat(40));
	await handIn(landed);
	expect(compared).toEqual([]);
	expect(recoveryDeps.recordRevision).not.toHaveBeenCalled();
	await handIn(osHead);
	expect(recoveryDeps.recordRevision).toHaveBeenCalledExactlyOnceWith(
		observerContext.db,
		expect.objectContaining({
			workItemId: "check",
			surface: "os",
			sha: osHead,
			liveCommits: [landed],
		}),
	);
});

it("releases every deploy blocker the green deploy contains, past any page or comparison cap", async () => {
	const open = Array.from({ length: 30 }, (_, n) => sha(n + 1));
	const diverged = open[29]!;
	recoveryDeps.deployBlocks.mockResolvedValueOnce(open);
	const fetch = vi.fn(async (url: string) => {
		const commit = /compare\/([a-f0-9]{40})\.\.\./.exec(url)![1]!;
		return Response.json(
			commit === diverged
				? { status: "diverged", merge_base_commit: { sha: sha(0) } }
				: {
						status: "ahead",
						merge_base_commit: { sha: commit },
						// The first comparison lists later blocker commits too.
						commits:
							commit === open[0]
								? open.slice(1, 12).map((s) => ({ sha: s }))
								: [],
					},
		);
	});
	vi.stubGlobal("fetch", fetch);
	await observe();
	const [, settled] = recoveryDeps.settleShip.mock.calls[0]!;
	expect([...settled.liveCommits].sort()).toEqual(open.slice(0, 29));
	expect(fetch.mock.calls.length).toBeLessThan(open.length);
});

it("passes on only the failed commits the release contains, and what it deployed", async () => {
	const [fixed, rolledBack, unknown] = [sha(1), sha(2), sha(3)];
	recoveryDeps.failedCommits.mockResolvedValue([fixed, rolledBack, unknown]);
	vi.stubGlobal("fetch", async (url: string) => {
		const commit = /compare\/([a-f0-9]{40})\.\.\./.exec(url)?.[1];
		if (commit === fixed)
			return Response.json({
				status: "ahead",
				merge_base_commit: { sha: fixed },
			});
		return commit === rolledBack
			? Response.json({
					status: "behind",
					merge_base_commit: { sha: "a".repeat(40) },
				})
			: new Response(null, { status: 503 });
	});
	await observe({
		surface: "all",
		summary: JSON.stringify({ deployedSurfaces: ["api", 7] }),
	});
	expect(recoveryDeps.settleShip).toHaveBeenCalledWith(
		{},
		expect.objectContaining({
			liveCommits: [fixed],
			deployedSurfaces: ["api"],
		}),
	);
});

it("ends a Mac release wait from the published release, never from the Ship deploy", async () => {
	const blocker = "b".repeat(40);
	const published = "c".repeat(40);
	recoveryDeps.deployBlocks.mockImplementation(async (_db, _orgId, surface) =>
		surface === "desktop" ? [blocker] : [],
	);
	vi.stubGlobal("fetch", async (url: string) =>
		url === "https://downloads.tedix.dev/desktop/latest.json"
			? Response.json({ sourceSha: published })
			: url.includes(`/compare/${blocker}...${published}`)
				? Response.json({
						status: "ahead",
						merge_base_commit: { sha: blocker },
					})
				: new Response(null, { status: 404 }),
	);
	await observe();
	expect(recoveryDeps.settleShip.mock.calls[0]![1].liveCommits).toEqual([]);
	expect(recoveryDeps.releaseBlocks).toHaveBeenCalledExactlyOnceWith(
		{},
		expect.objectContaining({
			orgId: "org-example",
			surface: "desktop",
			liveCommits: [blocker],
		}),
	);
});

it.each([
	["the child releases the parent on a rate limit", 12, [1, 11], 403],
	["a redirect leaves the undeployed child parked", 11, [1], 302],
])(
	"falls back to recorded push ancestry when GitHub refuses the compare: %s",
	async (_case, deployedN, releasedN, status) => {
		const deployed = sha(deployedN);
		const open = [sha(1), sha(11), sha(12), sha(99)].filter(
			(s) => s !== deployed,
		);
		recoveryDeps.deployBlocks.mockResolvedValueOnce(open);
		// Query results are newest delivery first; the child arrived before its parent.
		recoveryDeps.pushPage.mockResolvedValueOnce([
			{ sha: sha(99), beforeSha: sha(12), commitShas: [sha(99)] },
			{ sha: sha(2), beforeSha: null, commitShas: [sha(2), sha(1)] },
			{ sha: sha(11), beforeSha: sha(2), commitShas: [sha(11), sha(3)] },
			{ sha: sha(12), beforeSha: sha(11), commitShas: [sha(12)] },
		]);
		recoveryDeps.policy.mockResolvedValue({
			repositoryTargets: [
				{ repository: "example/repo", connectionInstanceId: "token-example" },
			],
		});
		const fetch = vi.fn(
			async (_url: string, _init: RequestInit) =>
				new Response(null, {
					status,
					headers:
						status === 302
							? { location: "https://example.com/redirect" }
							: { "x-ratelimit-remaining": "0" },
				}),
		);
		vi.stubGlobal("fetch", fetch);
		await observe({ sha: deployed });

		if (status === 302)
			expect(fetch).toHaveBeenCalledWith(
				expect.stringContaining(
					"https://api.github.com/repos/example/repo/compare/",
				),
				expect.objectContaining({
					redirect: "manual",
					headers: expect.objectContaining({
						Authorization: "Bearer token-example",
					}),
				}),
			);
		const [, settled] = recoveryDeps.settleShip.mock.calls[0]!;
		expect([...settled.liveCommits].sort()).toEqual(releasedN.map(sha));
	},
);

it.each([
	["prior", "behind", "ahead", false],
	["descendant", "ahead", "ahead", true],
	["wrong repository", "ahead", "diverged", false],
] as const)(
	"checks core-copy's serving revision: %s",
	async (_case, comparison, branchComparison, releases) => {
		const blocker = "1".repeat(40);
		const served = "2".repeat(40);
		recoveryDeps.deployBlocks.mockImplementation(async (_db, _orgId, surface) =>
			surface === "core-copy" ? [blocker] : [],
		);
		vi.stubGlobal("fetch", async (url: string) => {
			if (url === coreCopyHealthUrl)
				return Response.json({
					ok: true,
					service: "core-copy",
					deployedSha: served,
				});
			if (url.includes(`/example/repo/compare/${served}...main?`))
				return Response.json({
					status: branchComparison,
					merge_base_commit: { sha: served },
				});
			if (url.includes(`/example/repo/compare/${blocker}...${served}?`))
				return Response.json({
					status: comparison,
					merge_base_commit: { sha: blocker },
				});
			return new Response(null, { status: 404 });
		});
		const checked = observe({ kind: "release_check", surface: "all" });
		if (branchComparison === "diverged")
			await expect(checked).rejects.toThrow("outside the configured branch");
		else await checked;
		if (releases)
			expect(recoveryDeps.releaseBlocks).toHaveBeenCalledWith(
				{},
				expect.objectContaining({
					surface: "core-copy",
					liveCommits: [blocker],
				}),
			);
		else expect(recoveryDeps.releaseBlocks).not.toHaveBeenCalled();
	},
);

it.each([
	["trusted receipt", true, "example/ops", "example/ops", true],
	["direct tool call", false, "example/ops", "example/ops", false],
	["wrong revision repository", true, "example/repo", "example/ops", false],
	["wrong run repository", true, "example/ops", "example/repo", false],
] as const)(
	"matches the Ship workflow against ops history: %s",
	async (_case, verifiedGithubWorkflow, revisionRepo, runRepo, releases) => {
		const opsAncestor = "1".repeat(40);
		const opsRevision = "2".repeat(40);
		const productOnly = "3".repeat(40);
		const newerOps = "4".repeat(40);
		recoveryDeps.policy.mockResolvedValue({
			repositoryTargets: [
				{
					repository: "other/repo",
					shipRepository: "example/ops",
					connectionInstanceId: "unrelated-token",
				},
				{
					repository: "example/repo",
					shipRepository: "example/ops",
					connectionInstanceId: "ship-token",
				},
			],
		});
		recoveryDeps.deployBlocks.mockImplementation(async (_db, _orgId, surface) =>
			surface === "ship-workflow"
				? [opsAncestor, opsRevision, productOnly, newerOps]
				: [],
		);
		vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
			if (
				new Headers(init?.headers).get("Authorization") !== "Bearer ship-token"
			)
				return new Response(null, { status: 404 });
			if (url.includes(`/example/ops/compare/${opsAncestor}...${opsRevision}?`))
				return Response.json({
					status: "ahead",
					merge_base_commit: { sha: opsAncestor },
				});
			if (url.includes(`/example/ops/compare/${newerOps}...${opsRevision}?`))
				return Response.json({
					status: "behind",
					merge_base_commit: { sha: opsRevision },
				});
			return new Response(null, { status: 404 });
		});
		const observation = observe(
			{
				surface: "all",
				evidenceUrl: `https://github.com/${runRepo}/actions/runs/123`,
				summary: JSON.stringify({
					runId: 123,
					status: "completed",
					conclusion: "success",
					deployCompletedAt: "2026-12-17T12:00:00Z",
					shipRevision: { repository: revisionRepo, sha: opsRevision },
				}),
			},
			verifiedGithubWorkflow,
		);
		if (verifiedGithubWorkflow) await observation;
		else await expect(observation).rejects.toMatchObject({ code: "FORBIDDEN" });
		if (releases)
			expect(recoveryDeps.releaseBlocks).toHaveBeenCalledWith(
				{},
				expect.objectContaining({
					surface: "ship-workflow",
					repository: "example/ops",
					liveCommits: [opsRevision, opsAncestor],
				}),
			);
		else expect(recoveryDeps.releaseBlocks).not.toHaveBeenCalled();
	},
);
