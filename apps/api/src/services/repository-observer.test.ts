import { describe, expect, it, vi } from "vite-plus/test";
import {
	observerId,
	repairPathsAllowed,
	observeRepositoryEvent,
} from "./repository-observer";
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
	enqueue: vi.fn(),
	deployBlocks: vi.fn(async (..._args: unknown[]): Promise<string[]> => []),
	releaseBlocks: vi.fn(async (..._args: unknown[]) => {}),
	pushes: vi.fn(async (): Promise<unknown[]> => []),
	pushPage: vi.fn(async (): Promise<unknown[]> => []),
	aliases: new Map<string, string>(),
	policy: vi.fn(async (): Promise<unknown> => null),
}));
vi.mock("@orpc/server", async (importOriginal) => ({
	...(await importOriginal<typeof import("@orpc/server")>()),
	createRouterClient: () => ({ enqueueMessage: recoveryDeps.enqueue }),
}));
vi.mock("@tedix/db/queries/projects", () => ({
	getProjectByIdForOrganization: async () => ({
		id: "project-example",
		status: "active",
		metadata: {
			repositoryObserver: {
				repository: "example/repo",
				branch: "main",
				ownerTediId: "00000000-0000-4000-8000-000000000001",
				escalationUserId: "user-example",
				instructions:
					"Read the current repository and report verified evidence.",
			},
		},
	}),
}));
vi.mock("@tedix/db/queries/work-items/run-block", () => ({
	listOpenWorkDeployBlockCommits: recoveryDeps.deployBlocks,
	releaseWorkDeployBlocks: recoveryDeps.releaseBlocks,
}));
vi.mock("@tedix/db/queries/repository-observer", () => ({
	getRepositoryObservation: recoveryDeps.get,
	settleRecoveredRepositoryShipObservations: recoveryDeps.settleShip,
	findRepositoryPushObservations: recoveryDeps.pushes,
	listRepositoryPushObservations: recoveryDeps.pushPage,
}));
vi.mock("@tedix/db/queries/git-commit-aliases", () => ({
	createCommitResolver: () => ({
		resolveMany: async () => {},
		canonicalCommit: async (sha: string) =>
			recoveryDeps.aliases.get(sha) ?? sha,
	}),
}));
vi.mock("../kernel/request-home-source", () => ({
	readKernelRequestPolicy: recoveryDeps.policy,
}));
vi.mock("../kernel/request-target-readers", () => ({
	repositoryTargetGithubToken: async () => "token-example",
}));
it("settles an existing recovered incident while preserving the recovery wake and status", async () => {
	recoveryDeps.get.mockResolvedValue({ id: "incident" });
	recoveryDeps.enqueue.mockResolvedValue({ status: "queued" });
	const result = await observeRepositoryEvent(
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
			summary: "Recovered",
			evidenceUrl: "https://example.com/run",
		},
	);
	expect(result.status).toBe("recovery_queued");
	expect(recoveryDeps.enqueue).toHaveBeenCalledTimes(1);
	expect(recoveryDeps.settleShip).toHaveBeenCalledWith(
		{},
		expect.objectContaining({
			orgId: "org-example",
			projectId: "project-example",
			repository: "example/repo",
			branch: "main",
			surface: "api",
			now: expect.any(String),
		}),
	);
});

it("settles older incidents even when the green commit has no incident", async () => {
	recoveryDeps.get.mockResolvedValue(null);
	recoveryDeps.settleShip.mockClear();
	recoveryDeps.enqueue.mockClear();
	const result = await observeRepositoryEvent(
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
			summary: "Recovered",
			evidenceUrl: "https://example.com/run",
		},
	);
	expect(result.status).toBe("no_incident");
	expect(recoveryDeps.settleShip).toHaveBeenCalledTimes(1);
	expect(recoveryDeps.enqueue).not.toHaveBeenCalled();
});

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

it("checks CLI tags on a scheduled wake even if the Desktop feed is down", async () => {
	const published = "d".repeat(40);
	const waiting = "b".repeat(40);
	recoveryDeps.deployBlocks.mockImplementation(async (...args: unknown[]) =>
		args[2] === "desktop-nightly" ? [] : [waiting],
	);
	recoveryDeps.releaseBlocks.mockClear();
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
		expect(init.redirect).toBe("manual");
		if (url.endsWith("desktop/latest.json"))
			return new Response(null, { status: 503 });
		if (url.endsWith("/git/matching-refs/tags/cli-v"))
			return Response.json([
				{
					ref: "refs/tags/cli-v1.0.9",
					object: { type: "commit", sha: "9".repeat(40) },
				},
				{
					ref: "refs/tags/cli-v1.0.10",
					object: { type: "tag", sha: "e".repeat(40) },
				},
				{
					ref: "refs/tags/cli-v2.0.0-beta",
					object: { type: "commit", sha: "2".repeat(40) },
				},
			]);
		if (url.endsWith("/commits/cli-v1.0.10"))
			return Response.json({ sha: published });
		if (url.includes(`/compare/${waiting}...${published}`))
			return Response.json({
				status: "ahead",
				merge_base_commit: { sha: waiting },
			});
		throw new Error(`Unexpected fetch: ${url}`);
	});
	try {
		await expect(
			observeRepositoryEvent(
				{ db: {} } as Parameters<typeof observeRepositoryEvent>[0],
				"org-example",
				{
					projectId: "project-example",
					repository: "example/repo",
					branch: "main",
					sha: waiting,
					kind: "release_check",
					surface: "all",
					paths: [],
					commands: "",
					summary: "Check releases",
					evidenceUrl: "https://example.com/run",
				},
			),
		).rejects.toThrow("Release lookup failed: desktop");
		expect(recoveryDeps.releaseBlocks.mock.calls).toEqual([
			[
				{},
				expect.objectContaining({
					surface: "cli",
					liveCommits: [waiting],
				}),
			],
		]);
	} finally {
		vi.unstubAllGlobals();
		recoveryDeps.deployBlocks.mockReset().mockResolvedValue([]);
	}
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
		repositoryTargets: [{ repository: "example/repo" }],
	});
	recoveryDeps.get.mockResolvedValue(null);
	recoveryDeps.settleShip.mockClear();
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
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
		);
	} finally {
		vi.unstubAllGlobals();
		recoveryDeps.pushes.mockReset();
		recoveryDeps.pushPage.mockReset();
	}
	const warnings = warn.mock.calls.slice();
	warn.mockRestore();
	const [, settled] = recoveryDeps.settleShip.mock.calls[0]!;
	return { fetch, warnings, released: [...settled.liveCommits].sort() };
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
		const { fetch, warnings, released } = await shipGreenWithRefusedCompare(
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
		expect(warnings).toContainEqual([
			`deploy_blocker.compare.failed status=${status} rateLimitRemaining=${status === 403 ? "0" : "unknown"}`,
			expect.objectContaining({ commit: sha(1), status }),
		]);
		expect(released).toEqual(releasedN.map(sha));
	},
);

it("follows recorded pushes past one page and releases every stored SHA of a commit", async () => {
	const sha = (n: number) => n.toString(16).padStart(40, "0");
	const rewritten = "f".repeat(40);
	recoveryDeps.aliases.set(rewritten, sha(1));
	recoveryDeps.deployBlocks.mockResolvedValueOnce([sha(1), rewritten]);
	servePushes(
		Array.from({ length: 101 }, (_, n) => ({
			sha: sha(n + 1),
			beforeSha: n ? sha(n) : null,
			commitShas: [sha(n + 1)],
		})),
	);
	try {
		const { released } = await shipGreenWithRefusedCompare(sha(101));
		expect(released).toEqual([sha(1), rewritten]);
	} finally {
		recoveryDeps.aliases.clear();
	}
});

it("prefers the deployed commit's exact head push on an older page over a newer push that carries it", async () => {
	const sha = (n: number) => n.toString(16).padStart(40, "0");
	const deployed = sha(2);
	recoveryDeps.deployBlocks.mockResolvedValueOnce([sha(1)]);
	servePushes([
		{ sha: sha(1), beforeSha: null, commitShas: [sha(1)] },
		{ sha: deployed, beforeSha: sha(1), commitShas: [deployed] },
		...Array.from({ length: 100 }, (_, n) => ({
			sha: sha(0x1000 + n),
			beforeSha: n ? sha(0x1000 + n - 1) : deployed,
			commitShas: [sha(0x1000 + n)],
		})),
		// Newest: a rewrite whose carried alias canonicalizes to the deployed
		// commit, recorded without a parent.
		{ sha: sha(0x2000), beforeSha: null, commitShas: [sha(0x2000), deployed] },
	]);
	const { released } = await shipGreenWithRefusedCompare(deployed);
	expect(released).toEqual([sha(1)]);
});
