import { describe, expect, it, vi } from "vite-plus/test";
import { observeRepositoryEvent } from "./repository-observer";
import { observerId } from "./repository-observer-config";
import { repairPathsAllowed } from "./repository-observer-repair";
describe("repository observer safety", () => {
	it("keeps idempotency tenant-bound and stable across deliveries", async () => {
		expect(await observerId("org-a:repo:sha:surface")).toBe(
			await observerId("org-a:repo:sha:surface"),
		);
		expect(await observerId("org-a:repo:sha:surface")).not.toBe(
			await observerId("org-b:repo:sha:surface"),
		);
	});
	it("uses the shared matcher and excludes secrets, traversal and production configuration", () => {
		expect(repairPathsAllowed(["docs/public/a.md"], ["docs/**/*.md"])).toBe(
			true,
		);
		for (const path of [
			"../docs/a.md",
			"/docs/a.md",
			"docs/../secrets/token",
			".env",
			".env.local",
			".dev.vars",
			"secrets/token",
			"configuration/production-overlay.json",
			"apps/api/wrangler.jsonc",
			"apps/os/cloudflare.config.ts",
			"apps/api/src/a.ts",
		])
			expect(repairPathsAllowed([path], ["docs/**/*.md"])).toBe(false);
		for (const path of [
			".env",
			"secrets/token",
			"configuration/production-overlay.json",
			"apps/api/wrangler.jsonc",
			".github/workflows/deploy.yml",
			"packages/db/drizzle/change/migration.sql",
			"config/private.pem",
		])
			expect(repairPathsAllowed([path], ["**"])).toBe(false);
	});
});

const recoveryDeps = vi.hoisted(() => ({
	get: vi.fn(),
	settleShip: vi.fn(),
	deployBlocks: vi.fn(async (..._args: unknown[]): Promise<string[]> => []),
	releaseBlocks: vi.fn(async (..._args: unknown[]) => {}),
	pushes: vi.fn(async (): Promise<unknown[]> => []),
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
vi.mock("@tedix/db/queries/work-items/deploy-blocks", () => ({
	listOpenWorkDeployBlockCommits: recoveryDeps.deployBlocks,
	releaseWorkDeployBlocks: recoveryDeps.releaseBlocks,
}));
vi.mock("@tedix/db/queries/repository-observations", () => ({
	getRepositoryObservation: recoveryDeps.get,
}));
vi.mock("@tedix/db/queries/repository-observer-settlement", () => ({
	settleRecoveredRepositoryShipObservations: recoveryDeps.settleShip,
}));
vi.mock("@tedix/db/queries/repository-push-observations", () => ({
	findRepositoryPushObservations: recoveryDeps.pushes,
	listRepositoryPushObservations: recoveryDeps.pushPage,
}));
vi.mock("@tedix/db/queries/git-commit-aliases", () => ({
	createCommitResolver: () => ({
		resolveMany: async () => {},
		canonicalCommit: async (sha: string) => sha,
	}),
}));
vi.mock("../kernel/request-home-source", () => ({
	readKernelRequestPolicy: recoveryDeps.policy,
}));
vi.mock("../kernel/request-target-readers", () => ({
	repositoryTargetGithubToken: async (
		_context: unknown,
		_orgId: string,
		target: { connectionInstanceId?: string },
	) => target.connectionInstanceId ?? null,
}));
it("releases every deploy blocker the green deploy contains, past any page or comparison cap", async () => {
	const deployed = "a".repeat(40);
	const sha = (n: number) => n.toString(16).padStart(40, "0");
	const open = Array.from({ length: 30 }, (_, n) => sha(n + 1));
	const diverged = open[29]!;
	recoveryDeps.deployBlocks.mockResolvedValueOnce(open);
	recoveryDeps.get.mockResolvedValue(null);
	recoveryDeps.settleShip.mockClear();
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
	try {
		await observeRepositoryEvent(
			{ db: {} } as Parameters<typeof observeRepositoryEvent>[0],
			"org-example",
			{
				projectId: "project-example",
				repository: "example/repo",
				branch: "main",
				sha: deployed,
				kind: "ship_green",
				surface: "api",
				paths: [],
				commands: "",
				summary: "Deployed",
				evidenceUrl: "https://example.com/run",
			},
			{ verifiedGithubWorkflow: true },
		);
	} finally {
		vi.unstubAllGlobals();
	}
	const [, settled] = recoveryDeps.settleShip.mock.calls[0]!;
	expect([...settled.liveCommits].sort()).toEqual(open.slice(0, 29));
	expect(fetch.mock.calls.length).toBeLessThan(open.length);
});

it("ends a Mac release wait from the published release, never from the Ship deploy", async () => {
	const blocker = "b".repeat(40);
	const published = "c".repeat(40);
	recoveryDeps.deployBlocks.mockImplementation(async (...args: unknown[]) =>
		args[2] === "desktop" ? [blocker] : [],
	);
	recoveryDeps.get.mockResolvedValue(null);
	recoveryDeps.settleShip.mockClear();
	recoveryDeps.releaseBlocks.mockClear();
	const fetch = vi.fn(async (url: string) =>
		url === "https://downloads.tedix.dev/desktop/latest.json"
			? Response.json({ sourceSha: published })
			: url.includes(`/compare/${blocker}...${published}`)
				? Response.json({
						status: "ahead",
						merge_base_commit: { sha: blocker },
					})
				: new Response(null, { status: 404 }),
	);
	vi.stubGlobal("fetch", fetch);
	try {
		await observeRepositoryEvent(
			{ db: {} } as Parameters<typeof observeRepositoryEvent>[0],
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
				evidenceUrl: "https://example.com/run",
			},
			{ verifiedGithubWorkflow: true },
		);
	} finally {
		vi.unstubAllGlobals();
	}
	expect(recoveryDeps.deployBlocks).toHaveBeenCalledWith(
		{},
		"org-example",
		"api",
	);
	expect(recoveryDeps.settleShip.mock.calls[0]![1].liveCommits).toEqual([]);
	expect(recoveryDeps.releaseBlocks).toHaveBeenCalledTimes(1);
	expect(recoveryDeps.releaseBlocks).toHaveBeenCalledWith(
		{},
		expect.objectContaining({
			orgId: "org-example",
			surface: "desktop",
			liveCommits: [blocker],
		}),
	);
	recoveryDeps.deployBlocks.mockReset();
	recoveryDeps.deployBlocks.mockResolvedValue([]);
});

type PushFixture = {
	sha: string;
	beforeSha: string | null;
	commitShas: string[];
};
/** Serves push records in delivery order to both push queries. */
function servePushes(delivered: PushFixture[]) {
	const records = delivered.map((r, n) => ({
		...r,
		id: `push-${String(n).padStart(4, "0")}`,
		createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, n)).toISOString(),
	}));
	recoveryDeps.pushes.mockImplementation(async (...args: unknown[]) => {
		const { shas } = args[1] as { shas: string[] };
		return records.filter((r) =>
			shas.some((s) => r.sha === s || r.commitShas.includes(s)),
		);
	});
	recoveryDeps.pushPage.mockImplementation(async (...args: unknown[]) => {
		const { before, limit } = args[1] as {
			before?: { createdAt: string; id: string };
			limit: number;
		};
		return [...records]
			.reverse()
			.filter((r) => !before || r.createdAt < before.createdAt)
			.slice(0, limit);
	});
}

async function shipGreenWithRefusedCompare(
	deployed: string,
	responseInit: ResponseInit = {
		status: 403,
		headers: { "x-ratelimit-remaining": "0" },
	},
) {
	recoveryDeps.policy.mockResolvedValueOnce({
		repositoryTargets: [
			{ repository: "example/repo", connectionInstanceId: "token-example" },
		],
	});
	recoveryDeps.get.mockResolvedValue(null);
	recoveryDeps.settleShip.mockClear();
	const fetch = vi.fn(
		async (_url: string, _init: RequestInit) =>
			new Response(null, responseInit),
	);
	vi.stubGlobal("fetch", fetch);
	try {
		await observeRepositoryEvent(
			{ db: {} } as Parameters<typeof observeRepositoryEvent>[0],
			"org-example",
			{
				projectId: "project-example",
				repository: "example/repo",
				branch: "main",
				sha: deployed,
				kind: "ship_green",
				surface: "api",
				paths: [],
				commands: "",
				summary: "Deployed",
				evidenceUrl: "https://example.com/run",
			},
			{ verifiedGithubWorkflow: true },
		);
	} finally {
		vi.unstubAllGlobals();
		recoveryDeps.pushes.mockReset();
		recoveryDeps.pushPage.mockReset();
	}
	const [, settled] = recoveryDeps.settleShip.mock.calls[0]!;
	return { fetch, released: [...settled.liveCommits].sort() };
}

it.each([
	["the child releases the parent on a rate limit", 12, [1, 11], 403],
	["a redirect leaves the undeployed child parked", 11, [1], 302],
])(
	"falls back to recorded push ancestry when GitHub refuses the compare: %s",
	async (_case, deployedN, releasedN, status) => {
		const sha = (n: number) => n.toString(16).padStart(40, "0");
		const deployed = sha(deployedN);
		const open = [sha(1), sha(11), sha(12), sha(99)].filter(
			(s) => s !== deployed,
		);
		recoveryDeps.deployBlocks.mockResolvedValueOnce(open);
		// Delivered child first: arrival order is the reverse of Git ancestry.
		servePushes([
			{ sha: sha(12), beforeSha: sha(11), commitShas: [sha(12)] },
			{ sha: sha(11), beforeSha: sha(2), commitShas: [sha(11), sha(3)] },
			{ sha: sha(2), beforeSha: null, commitShas: [sha(2), sha(1)] },
			{ sha: sha(99), beforeSha: sha(12), commitShas: [sha(99)] },
		]);
		const { fetch, released } = await shipGreenWithRefusedCompare(
			deployed,
			status === 302
				? { status, headers: { location: "https://example.com/redirect" } }
				: undefined,
		);
		expect(fetch).toHaveBeenCalledTimes(open.length);
		expect(fetch.mock.calls[0]![1]).toMatchObject({
			redirect: "manual",
			headers: { Authorization: "Bearer token-example" },
		});
		expect(released).toEqual(releasedN.map(sha));
	},
);

const observerContext = { db: {} } as Parameters<
	typeof observeRepositoryEvent
>[0];
const observerEvent = {
	projectId: "project-example",
	repository: "example/repo",
	branch: "main",
	sha: "f".repeat(40),
	surface: "all",
	paths: [],
	commands: "",
	summary: "Check releases",
	evidenceUrl: "https://github.com/example/repo/actions/runs/111",
};

it.each([
	["prior", "behind", "ahead", false],
	["descendant", "ahead", "ahead", true],
	["wrong repository", "ahead", "diverged", false],
] as const)(
	"checks core-copy's serving revision: %s",
	async (_case, comparison, branchComparison, releases) => {
		const blocker = "1".repeat(40);
		const served = "2".repeat(40);
		recoveryDeps.releaseBlocks.mockClear();
		recoveryDeps.deployBlocks.mockImplementation(async (...args) =>
			args[2] === "core-copy" ? [blocker] : [],
		);
		const fetch = vi.fn(async (url: string) => {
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
		vi.stubGlobal("fetch", fetch);
		try {
			const checked = observeRepositoryEvent(observerContext, "org-example", {
				...observerEvent,
				kind: "release_check",
			});
			if (branchComparison === "diverged")
				await expect(checked).rejects.toThrow("outside the configured branch");
			else await expect(checked).resolves.toMatchObject({ status: "checked" });
			if (releases)
				expect(recoveryDeps.releaseBlocks).toHaveBeenCalledWith(
					{},
					expect.objectContaining({
						surface: "core-copy",
						liveCommits: [blocker],
					}),
				);
			else expect(recoveryDeps.releaseBlocks).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
			recoveryDeps.deployBlocks.mockReset().mockResolvedValue([]);
		}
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
		recoveryDeps.releaseBlocks.mockClear();
		recoveryDeps.deployBlocks.mockImplementation(async (...args) =>
			args[2] === "ship-workflow"
				? [opsAncestor, opsRevision, productOnly, newerOps]
				: [],
		);
		const fetch = vi.fn(async (url: string, init?: RequestInit) => {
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
		vi.stubGlobal("fetch", fetch);
		try {
			const observation = observeRepositoryEvent(
				observerContext,
				"org-example",
				{
					...observerEvent,
					kind: "ship_green",
					evidenceUrl: `https://github.com/${runRepo}/actions/runs/123`,
					summary: JSON.stringify({
						runId: 123,
						status: "completed",
						conclusion: "success",
						deployCompletedAt: "2026-12-17T12:00:00Z",
						shipRevision: { repository: revisionRepo, sha: opsRevision },
					}),
				},
				{ verifiedGithubWorkflow },
			);
			if (verifiedGithubWorkflow) await observation;
			else
				await expect(observation).rejects.toMatchObject({ code: "FORBIDDEN" });
			if (releases)
				expect(recoveryDeps.releaseBlocks).toHaveBeenCalledWith(
					{},
					expect.objectContaining({
						surface: "ship-workflow",
						liveCommits: [opsRevision, opsAncestor],
					}),
				);
			else expect(recoveryDeps.releaseBlocks).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
			recoveryDeps.deployBlocks.mockReset().mockResolvedValue([]);
			recoveryDeps.policy.mockReset().mockResolvedValue(null);
		}
	},
);
