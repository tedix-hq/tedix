import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as module from "../../../plugins/tedix/.opencode-plugin/index.js";

const SESSION = "ses_ea08bec38ffeGv2rruD2pzxAuC";
let directory: string;
let path: string | undefined;
let dataHome: string | undefined;
const realFetch = globalThis.fetch;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "tedix-opencode-plugin-"));
	path = process.env.PATH;
	dataHome = process.env.XDG_DATA_HOME;
	process.env.XDG_DATA_HOME = directory;
});
afterEach(() => {
	globalThis.fetch = realFetch;
	process.env.PATH = path;
	if (dataHome === undefined) delete process.env.XDG_DATA_HOME;
	else process.env.XDG_DATA_HOME = dataHome;
	rmSync(directory, { recursive: true, force: true });
});

/** A fake `tedix` that logs each call and prints a context for it. */
function fakeCli(script = "") {
	const bin = join(directory, "bin");
	const stub = join(bin, "tedix");
	mkdirSync(bin);
	writeFileSync(
		stub,
		`#!/bin/sh
input=$(cat)
printf '%s\\t%s\\n' "$*" "$input" >> "${join(directory, "calls")}"
${script}
printf '{"hookSpecificOutput":{"additionalContext":"context from %s"}}\\n' "$2"
`,
	);
	chmodSync(stub, 0o700);
	process.env.PATH = `${bin}:/usr/bin:/bin`;
}

const plugin = (options?: Record<string, unknown>) =>
	module.default.server({ directory } as never, options);

const message = (sessionID = SESSION) => ({
	message: { id: "msg_1" },
	parts: [{ type: "text", text: "Find the Work for this task", id: "prt_1" }],
	sessionID,
});

test("a tedix found only through a project-relative PATH entry never runs", async () => {
	fakeCli();
	const cwd = process.cwd();
	process.chdir(directory);
	try {
		// Relative entries resolve inside the opened project folder.
		process.env.PATH = `bin:.:/usr/bin:/bin`;
		const hooks = await plugin();
		const output = message();
		await hooks["chat.message"]!(
			{ sessionID: SESSION } as never,
			output as never,
		);
		expect(output.parts).toHaveLength(1);
		expect(readdirSync(directory)).not.toContain("calls");
	} finally {
		process.chdir(cwd);
	}
});

const MODELS_URL = "https://api.tedix.dev/v1";
const ISSUER = "https://issuer.example/tedix";
const TOOLS_URL = "https://connect.mcp.tedix.dev/mcp";

/** The Tedix sign-in and models addresses; other addresses fail the test. */
function fakeTedix(claims: Record<string, unknown> = {}) {
	const grants: URLSearchParams[] = [];
	const bearers: (string | null)[] = [];
	const token = () =>
		`e30.${Buffer.from(
			JSON.stringify({
				aud: ["client", MODELS_URL],
				scope: "inference.invoke",
				n: grants.length,
				...claims,
			}),
		).toString("base64url")}.sig`;
	const answers: Record<string, (init?: RequestInit) => unknown> = {
		"https://api.tedix.dev/.well-known/oauth-protected-resource/v1": () => ({
			resource: MODELS_URL,
			authorization_servers: [ISSUER],
			scopes_supported: ["inference.invoke"],
		}),
		[`${ISSUER}/.well-known/oauth-authorization-server`]: () => ({
			issuer: ISSUER,
			authorization_endpoint: `${ISSUER}/authorize`,
			token_endpoint: `${ISSUER}/token`,
			code_challenge_methods_supported: ["S256"],
		}),
		[`${ISSUER}/token`]: (init) => {
			grants.push(new URLSearchParams(String(init?.body)));
			return {
				access_token: token(),
				refresh_token: `refresh-${grants.length}`,
				expires_in: 3600,
			};
		},
		[`${MODELS_URL}/models`]: (init) => {
			bearers.push(new Headers(init?.headers).get("authorization"));
			return { data: [{ id: "azure-openai/example" }] };
		},
		[`${MODELS_URL}/chat/completions`]: (init) => {
			bearers.push(new Headers(init?.headers).get("authorization"));
			return {};
		},
	};
	globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
		const answer = answers[String(input)];
		if (!answer) throw new Error(`Unexpected request to ${input}`);
		return Response.json(answer(init));
	}) as typeof fetch;
	return { grants, bearers };
}

/** OpenCode 1's credential file and the client call that writes it. */
function authStore() {
	const file = join(directory, "opencode", "auth.json");
	mkdirSync(join(directory, "opencode"), { recursive: true });
	const read = async () => JSON.parse(readFileSync(file, "utf8")).tedix;
	const write = (value: unknown) =>
		writeFileSync(file, JSON.stringify({ tedix: value }));
	const client = {
		auth: {
			set: async ({ path, body }: { path: { id: string }; body: unknown }) => {
				expect(path.id).toBe("tedix");
				write(body);
			},
		},
	};
	const hooks = () =>
		module.default.server({ directory, client } as never, { hooks: false });
	return { read, write, hooks };
}

test("OpenCode 1 signs in for models only, then lists and calls them with that token", async () => {
	const tedix = fakeTedix();
	const store = authStore();
	const { auth } = await store.hooks();
	const started = await auth!.methods[0]!.authorize();
	const url = new URL(started.url);
	expect(url.searchParams.get("scope")).toBe("inference.invoke");
	expect(url.searchParams.get("resource")).toBe(MODELS_URL);
	const callback = new URL(url.searchParams.get("redirect_uri")!);

	callback.search = "?code=stolen&state=other";
	expect((await realFetch(callback)).status).toBe(400);
	expect(tedix.grants).toHaveLength(0);

	callback.searchParams.set("code", "code-1");
	callback.searchParams.set("state", url.searchParams.get("state")!);
	expect((await realFetch(callback)).status).toBe(200);
	const { type, ...tokens } = await started.callback();
	expect(type).toBe("success");
	const [grant] = tedix.grants;
	expect(grant!.get("resource")).toBe(MODELS_URL);
	expect(url.searchParams.get("code_challenge")).toBe(
		createHash("sha256")
			.update(grant!.get("code_verifier")!)
			.digest("base64url"),
	);

	store.write({ type: "oauth", ...tokens });
	const signedIn = await store.hooks();
	const config: Record<string, any> = {};
	await signedIn.config(config);
	expect(Object.keys(config.provider.tedix.models)).toEqual([
		"azure-openai/example",
	]);
	// The tools connection carries no models credential.
	expect(config.mcp.tedix.url).toBe(TOOLS_URL);
	expect(JSON.stringify(config)).not.toContain(tokens.access);

	const { fetch: send } = (await signedIn.auth!.loader(
		store.read as never,
		config.provider.tedix,
	)) as { fetch: typeof fetch };
	await send(`${MODELS_URL}/chat/completions`, {
		headers: { Authorization: "Bearer placeholder" },
	});
	expect(new Set(tedix.bearers)).toEqual(new Set([`Bearer ${tokens.access}`]));
	await expect(send(TOOLS_URL)).rejects.toThrow("only with Tedix");
});

test("a sign-in that returns a tools token is refused and never reaches the models address", async () => {
	for (const claims of [
		{ aud: TOOLS_URL },
		{ scope: "inference.invoke mcp:work.read" },
		{ scope: "mcp:work.read" },
	]) {
		const tedix = fakeTedix(claims);
		const { auth } = await authStore().hooks();
		const started = await auth!.methods[0]!.authorize();
		const url = new URL(started.url);
		const callback = new URL(url.searchParams.get("redirect_uri")!);
		callback.searchParams.set("code", "code-1");
		callback.searchParams.set("state", url.searchParams.get("state")!);
		expect((await realFetch(callback)).status).toBe(400);
		expect(await started.callback()).toEqual({ type: "failed" });
		expect(tedix.bearers).toEqual([]);
	}
});

test("an expired OpenCode 1 sign-in is renewed once across processes", async () => {
	// Reusing a renewed refresh token makes the issuer end the whole sign-in.
	const tedix = fakeTedix();
	const store = authStore();
	store.write({ type: "oauth", access: "old", refresh: "first", expires: 1 });
	const senders = await Promise.all(
		[1, 2].map(async () => {
			const { auth } = await store.hooks();
			return (await auth!.loader(store.read as never, {} as never)) as {
				fetch: typeof fetch;
			};
		}),
	);
	await Promise.all(
		[...senders, ...senders].map((sender) =>
			sender.fetch(`${MODELS_URL}/chat/completions`),
		),
	);
	expect(tedix.grants.map((grant) => grant.get("refresh_token"))).toEqual([
		"first",
	]);
	expect((await store.read()).refresh).toBe("refresh-1");
	expect(new Set(tedix.bearers).size).toBe(1);
	expect(tedix.bearers).not.toContain("Bearer old");
});

test("OpenCode 2 offers the models of the active sign-in and drops them when it is removed", async () => {
	const tedix = fakeTedix();
	const connection = { type: "credential", id: "cred_1" };
	let active: typeof connection | undefined = connection;
	let method: any;
	let applyProvider: (editor: unknown) => void = () => {};
	let send: (event: unknown) => void = () => {};
	let reloaded: () => void = () => {};
	const reload = () => new Promise<void>((done) => (reloaded = done));
	const hook = async () => {};
	const first = reload();
	const cleanup = await module.default.setup({
		location: { directory },
		options: { hooks: false, mcp: false },
		session: { hook },
		tool: { hook },
		shell: { hook },
		skill: { transform: hook },
		event: {
			async *subscribe() {
				for (;;) yield await new Promise((next) => (send = next));
			},
		},
		integration: {
			transform: async (apply: (editor: unknown) => void) =>
				apply({
					update: () => {},
					method: { update: (value: unknown) => (method = value) },
				}),
			connection: {
				active: async () => active,
				resolve: async () => ({ type: "oauth", access: "models-token" }),
			},
		},
		provider: {
			transform: async (apply: typeof applyProvider) => {
				applyProvider = apply;
			},
			reload: async () => reloaded(),
		},
	} as never);
	const added = () => {
		const providers: any[] = [];
		applyProvider({ add: (value: unknown) => providers.push(value) });
		return providers;
	};
	try {
		await first;
		expect(added()).toMatchObject([
			{
				info: { id: "tedix", settings: { baseURL: MODELS_URL } },
				models: [{ id: "azure-openai/example" }],
				sourceConnection: connection,
			},
		]);
		expect(tedix.bearers).toEqual(["Bearer models-token"]);
		expect(
			await method.refresh({ type: "oauth", refresh: "first", methodID: "x" }),
		).toMatchObject({ type: "oauth", methodID: "x", refresh: "refresh-1" });

		active = undefined;
		const second = reload();
		send({ type: "credential.updated", data: { integrationID: "tedix" } });
		await second;
		expect(added()).toEqual([]);
	} finally {
		(cleanup as () => void)();
	}
});
