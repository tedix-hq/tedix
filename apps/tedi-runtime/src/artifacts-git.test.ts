import assert from "node:assert/strict";
import {
	commitDailyLogs,
	commitPrefixSnapshot,
	planPrefixRemovals,
} from "./artifacts-git";
import { createArtifactsGitHttp } from "./artifacts-git-http";
import {
	readFileFromExistingRepo,
	readFileFromRepo,
} from "./artifacts-git-read";

assert.deepEqual(
	planPrefixRemovals(
		["workspace/z.md", "workspace/keep.md", "workspace/a.md", "MEMORY.md"],
		["workspace/keep.md"],
		"workspace/",
	),
	["workspace/a.md", "workspace/z.md"],
	"only stale files inside the snapshot prefix are removed",
);

// Exercise the real Git client with protocol responses at the HTTP boundary.
const packet = (text: string) =>
	`${(Buffer.byteLength(text) + 4).toString(16).padStart(4, "0")}${text}`;
const emptyRef = "0000000000000000000000000000000000000000 capabilities^{}";
const mainRef = "1111111111111111111111111111111111111111 refs/heads/main";
const accepted =
	packet(`\x01${packet("unpack ok\n")}${packet("ok refs/heads/main\n")}0000`) +
	"0000";

function gitServer({
	uploadRef = emptyRef,
	receiveRef = emptyRef,
	push,
}: {
	uploadRef?: string;
	receiveRef?: string;
	push?: (body: RequestInit["body"]) => string;
}): typeof fetch {
	return (async (input, init) => {
		const receive = String(input).includes("git-receive-pack");
		const service = receive ? "git-receive-pack" : "git-upload-pack";
		if (init?.method === "POST") {
			if (!receive) throw new Error("clone network failure");
			assert.ok(push, "unexpected Git push");
			return new Response(push(init.body), {
				headers: { "Content-Type": `application/x-${service}-result` },
			});
		}
		const ref = receive ? receiveRef : uploadRef;
		const capabilities = receive
			? "report-status delete-refs ofs-delta side-band-64k"
			: "shallow";
		return new Response(
			`${packet(`# service=${service}\n`)}0000${packet(`${ref}\0${capabilities}\n`)}0000`,
			{ headers: { "Content-Type": `application/x-${service}-advertisement` } },
		);
	}) as typeof fetch;
}

const originalFetch = globalThis.fetch;
const originalTimeout = AbortSignal.timeout;
const account = "account";
const namespace = "namespace";
const tedi = "tedi";
const path = "workspace/daily/2026-10-04.md";
const remote = "https://artifacts.example/repo.git";
let active = true;
let openHandles = 0;
let tokens = 0;
let uploads = 0;
const assertReady = async () => {
	if (!active) throw new Error("original operation held");
};
const artifacts = {
	async get() {
		openHandles++;
		return {
			[Symbol.dispose]() {
				openHandles--;
			},
			async createToken() {
				tokens++;
				return { plaintext: "secret?expires=123" };
			},
		};
	},
} as unknown as Artifacts;
const args = {
	artifacts,
	assertReady,
	accountId: account,
	namespace,
	tediId: tedi,
	slug: tedi,
	files: [{ path, content: "owned original" }],
	message: "original log",
};
const readLog = (binding = artifacts) =>
	readFileFromRepo(binding, account, namespace, tedi, tedi, path, assertReady);

try {
	// A server that never sends headers must still release the request.
	AbortSignal.timeout = () => originalTimeout(10);
	globalThis.fetch = (async (_input, init) => {
		const signal = init?.signal;
		assert.ok(signal, "Artifacts Git fetch must have a deadline signal");
		return new Promise<Response>((_resolve, reject) => {
			signal.addEventListener("abort", () => reject(signal.reason), {
				once: true,
			});
		});
	}) as typeof fetch;
	await assert.rejects(
		createArtifactsGitHttp().request({ url: `${remote}/info/refs` }),
		{ name: "TimeoutError" },
	);
	AbortSignal.timeout = originalTimeout;

	const acceptPush = gitServer({
		push(body) {
			assert.ok(body instanceof Uint8Array && body.byteLength > 0);
			uploads++;
			active = false; // The acknowledgement belongs to the already-issued upload.
			return accepted;
		},
	});
	globalThis.fetch = (async (input, init) => {
		assert.equal(openHandles, 0, "release the repo before Git I/O");
		return acceptPush(input, init);
	}) as typeof fetch;
	assert.equal(
		(await commitDailyLogs(args)).acknowledgedRef,
		"refs/heads/main",
	);
	assert.equal(uploads, 1);

	globalThis.fetch = (async () => {
		assert.fail("no Git request may be sent without admission");
	}) as typeof fetch;
	await assert.rejects(commitDailyLogs(args), /held/);

	active = true;
	async function* delayedBody() {
		yield new Uint8Array([1]);
		active = false;
		yield new Uint8Array([2]);
	}
	await assert.rejects(
		createArtifactsGitHttp(assertReady).request({
			url: `${remote}/git-receive-pack`,
			method: "POST",
			body: delayedBody(),
		}),
		/held/,
	);

	active = true;
	const priorTokens = tokens;
	const revoked = {
		async get() {
			active = false;
			return artifacts.get(tedi);
		},
	} as unknown as Artifacts;
	await assert.rejects(
		commitDailyLogs({ ...args, artifacts: revoked }),
		/held/,
	);
	assert.equal(tokens, priorTokens, "a held operation cannot mint a token");
	assert.equal(openHandles, 0, "release the repo even when admission changes");

	active = true;
	const missing = {
		async get() {
			throw { code: "NOT_FOUND" };
		},
	} as unknown as Artifacts;
	assert.equal(await readLog(missing), null, "reads must not provision repos");

	// A clone failure must neither overwrite a repo nor look like a missing file.
	globalThis.fetch = gitServer({ uploadRef: mainRef });
	await assert.rejects(
		commitPrefixSnapshot({ ...args, prefix: "workspace/" }),
		/clone network failure/,
	);
	await assert.rejects(readLog(), /clone network failure/);

	globalThis.fetch = gitServer({ receiveRef: mainRef });
	await assert.rejects(commitDailyLogs(args), { code: "PushRejectedError" });

	globalThis.fetch = gitServer({ push: () => "0000" });
	await assert.rejects(commitDailyLogs(args), /Expected|acknowledged/);

	const denied = {
		async get() {
			const handle = await artifacts.get(tedi);
			handle.createToken = async () => {
				throw new Error("read token denied");
			};
			return handle;
		},
	} as unknown as Artifacts;
	await assert.rejects(
		readFileFromExistingRepo(denied, account, namespace, tedi, "MEMORY.md"),
		/read token denied/,
	);
	assert.equal(
		openHandles,
		0,
		"release the repo even when token issuance fails",
	);
} finally {
	globalThis.fetch = originalFetch;
	AbortSignal.timeout = originalTimeout;
}
