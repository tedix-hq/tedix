import assert from "node:assert/strict";
import {
	executeRepoCommitFromLedger,
	readReviewedRepoBase,
} from "./repo-commit";
import { RepoAuthError, RepoStaleRevisionError } from "./repo-errors";
import { readRepoRevisionExpectation } from "./repo-reads";
import { commitRepoChanges } from "./repo-writes";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const TREE = "d".repeat(40);
const ABSENT = "0".repeat(40);
const input = {
	owner: "fictional",
	repo: "demo",
	baseRef: "main",
	branch: "feat/change",
	token: "fictional-test-token",
};
const changes = [{ path: "demo.txt", content: "hello" }];
const published = { commitSha: C, branchRef: "refs/heads/feat/change" };

function publish(targetSha: string | null = A, resultTreeSha = TREE) {
	return commitRepoChanges({
		...input,
		message: "Reviewed change",
		changes,
		revisionExpectation: {
			baseSha: A,
			targetSha,
			exactTreeValidation: {
				version: "v1",
				baseSha: A,
				resultTreeSha,
				orderedChangesDigest: "c".repeat(64),
				gateRecipeDigest: "d".repeat(64),
				processId: "test-check",
				terminalEvidenceRef: "r2://test/check/evidence.json",
				exitCode: 0,
			},
		},
	});
}

function provider({
	base = A,
	target = A,
	moveAfterCommit,
	moveAtPublication,
	replyMode,
}: {
	base?: string;
	target?: string | null;
	moveAfterCommit?: string;
	moveAtPublication?: string;
	replyMode?:
		| "forbidden"
		| "graphql-error"
		| "missing"
		| "lost"
		| "applied-missing";
} = {}) {
	const state = {
		target,
		writes: [] as string[],
		parents: undefined as unknown,
	};
	globalThis.fetch = async (request, init) => {
		const path = new URL(String(request)).pathname;
		const method = init?.method ?? "GET";
		assert.equal(
			new Headers(init?.headers).get("Authorization"),
			`Bearer ${input.token}`,
		);
		if (method === "GET") {
			switch (path) {
				case "/repos/fictional/demo":
					return Response.json({ node_id: "fictional-repository-node" });
				case "/repos/fictional/demo/git/ref/heads/main":
					return Response.json({ object: { sha: base } });
				case "/repos/fictional/demo/git/ref/heads/feat/change":
					return state.target === null
						? Response.json({}, { status: 404 })
						: Response.json({ object: { sha: state.target } });
				case `/repos/fictional/demo/git/commits/${A}`:
					return Response.json({ tree: { sha: "tree-old" } });
			}
			throw new Error(`Unexpected read ${path}`);
		}

		state.writes.push(path);
		assert.equal(method, "POST");
		switch (path) {
			case "/repos/fictional/demo/git/blobs":
				return Response.json({ sha: "blob-new" });
			case "/repos/fictional/demo/git/trees":
				return Response.json({ sha: TREE });
			case "/repos/fictional/demo/git/commits":
				state.parents = JSON.parse(String(init?.body)).parents;
				if (moveAfterCommit) state.target = moveAfterCommit;
				return Response.json({ sha: C });
			case "/graphql": {
				const { repositoryId, refUpdates, clientMutationId } = JSON.parse(
					String(init?.body),
				).variables.input;
				assert.equal(repositoryId, "fictional-repository-node");
				const [update] = refUpdates;
				assert.equal(update.name, "refs/heads/feat/change");
				assert.equal(update.force, false);

				if (moveAtPublication) state.target = moveAtPublication;
				if (replyMode === "forbidden")
					return Response.json({}, { status: 403 });
				const receipt = { data: { updateRefs: { clientMutationId } } };
				if (replyMode === "graphql-error")
					return Response.json({ ...receipt, errors: [{ message: "Denied" }] });
				const missing = { data: { updateRefs: null } };
				if (
					replyMode === "missing" ||
					update.beforeOid !== (state.target ?? ABSENT)
				)
					return Response.json(missing);

				state.target = update.afterOid;
				if (replyMode === "lost") throw new Error("Transport lost after apply");
				return Response.json(
					replyMode === "applied-missing" ? missing : receipt,
				);
			}
		}
		throw new Error(`Unexpected write ${path}`);
	};
	return state;
}

function refWrites(state: ReturnType<typeof provider>) {
	return state.writes.filter(
		(path) => path === "/graphql" || path.includes("/git/refs"),
	);
}

const originalFetch = globalThis.fetch;
try {
	const staleBase = provider({ base: B });
	await assert.rejects(
		readRepoRevisionExpectation(input, A),
		RepoStaleRevisionError,
	);
	await assert.rejects(publish(), RepoStaleRevisionError);
	assert.deepEqual(
		staleBase.writes,
		[],
		"a stale base cannot create Git objects",
	);

	const wrongTree = provider();
	await assert.rejects(publish(A, "e".repeat(40)), RepoStaleRevisionError);
	assert.deepEqual(
		refWrites(wrongTree),
		[],
		"an unreviewed tree cannot publish",
	);

	const movedHead = provider({ moveAfterCommit: B });
	await assert.rejects(publish(), RepoStaleRevisionError);
	assert.deepEqual(
		refWrites(movedHead),
		[],
		"a known stale target cannot publish",
	);

	// An ancestor can still fast-forward to C. The exact-head fence must reject
	// that race as well as creation of a branch that was absent at review.
	for (const [target, competingHead] of [
		[B, A],
		[null, B],
	] as const) {
		const race = provider({ target, moveAtPublication: competingHead });
		await assert.rejects(publish(target), RepoStaleRevisionError);
		assert.equal(race.target, competingHead);
		assert.deepEqual(
			refWrites(race),
			["/graphql"],
			"no REST fallback or retry",
		);
	}

	const existing = provider({ target: B });
	assert.deepEqual(await publish(B), published);
	assert.deepEqual(
		existing.parents,
		[A],
		"the reviewed base is the commit parent",
	);
	assert.equal(existing.target, C);

	const absent = provider({ target: null });
	await publish(null);
	assert.equal(absent.target, C, "the absent branch can be created atomically");

	for (const [replyMode, error] of [
		["forbidden", RepoAuthError],
		["graphql-error", /atomic reference update rejected/],
		["missing", /atomic reference update rejected/],
	] as const) {
		const refused = provider({ replyMode });
		await assert.rejects(publish(), error, replyMode);
		assert.deepEqual(refWrites(refused), ["/graphql"], replyMode);
	}

	for (const replyMode of ["lost", "applied-missing"] as const) {
		const uncertain = provider({ replyMode });
		assert.deepEqual(await publish(), published, replyMode);
		assert.deepEqual(
			refWrites(uncertain),
			["/graphql"],
			"reconciliation is read-only",
		);
	}
} finally {
	globalThis.fetch = originalFetch;
}

const originUrl = "https://github.com/fictional/demo";
function reviewedBase({
	origin = `${originUrl}.git`,
	baseRef = input.baseRef,
	head = A,
	originExit = 0,
} = {}) {
	return readReviewedRepoBase({
		...input,
		baseRef,
		git: async (argv) => {
			switch (argv.join(" ")) {
				case "config --get remote.origin.url":
					return { stdout: origin, exitCode: originExit };
				case "rev-parse HEAD":
					return { stdout: head, exitCode: 0 };
				default:
					throw new Error(`Unexpected git command: ${argv.join(" ")}`);
			}
		},
	});
}

for (const origin of [originUrl, `${originUrl}.git`]) {
	assert.equal(await reviewedBase({ origin }), A, origin);
}
for (const [reason, options] of [
	["different repository", { origin: "https://github.com/other/demo.git" }],
	[
		"embedded credentials",
		{ origin: "https://user:secret@github.com/fictional/demo.git" },
	],
	["origin query", { origin: `${originUrl}.git?x=1` }],
	["different host", { origin: "https://gitlab.com/fictional/demo.git" }],
	["failed origin lookup", { originExit: 128 }],
	["unsafe base ref", { baseRef: "../main" }],
	["unresolved HEAD", { head: "HEAD" }],
] as const) {
	assert.equal(await reviewedBase(options), null, reason);
}

let decrypted = false;
const missing = await executeRepoCommitFromLedger({
	row: {
		...input,
		id: "fictional-ledger",
		message: "demo",
		changesJson: JSON.stringify({ changes }),
		openPr: false,
		prBase: null,
	},
	deps: {
		decryptPat: async () => {
			decrypted = true;
			return "unused";
		},
		commitRepoChanges: async () => assert.fail("must not publish"),
		openPullRequest: async () => assert.fail("must not create PR"),
	},
});
assert.equal(!missing.ok && missing.code, "repo_revision_missing");
assert.equal(
	decrypted,
	false,
	"legacy ledger is rejected before credentials are read",
);
