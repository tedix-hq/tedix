/**
 * Tedix models in OpenCode: a provider with its own browser sign-in, separate
 * from the Tedix tools connection.
 *
 * Tokens are requested for the models address with only `inference.invoke`,
 * and any other token is refused. OpenCode keeps them under the `tedix`
 * provider; the tools sign-in lives in OpenCode's MCP storage, which this file
 * never reads. The hosted client and its one registered callback serve both:
 * the two addresses have different issuers, consents and refresh tokens.
 */
import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	mkdirSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export const OAUTH_CLIENT_ID =
	"https://os.tedix.dev/.well-known/oauth-client/opencode.json";
/** The client's only registered redirect; OpenCode 2 otherwise picks a random port. */
export const OAUTH_REDIRECT_URI = "http://127.0.0.1:19876/mcp/oauth/callback";

const PROVIDER = "tedix";
const NAME = "Tedix";
const LABEL = "Sign in with Tedix";
const INSTRUCTIONS =
	"Choose one organization in your browser and allow it to use models.";
const RESOURCE = "https://api.tedix.dev/v1";
const RESOURCE_METADATA =
	"https://api.tedix.dev/.well-known/oauth-protected-resource/v1";
const SCOPE = "inference.invoke";
const PROTOCOL_SCOPES = ["openid", "offline_access", "profile", "email"];
const SIGN_IN_LIFETIME = 5 * 60_000;
/** The model list carries no limits; these are OpenCode 2's own defaults. */
const LIMIT = { context: 200_000, output: 32_000 };

class RefusedError extends Error {}

/** Never follows a redirect, which could carry a token to another address. */
async function request(url, init) {
	const response = await fetch(url, {
		...init,
		redirect: "error",
		signal: AbortSignal.timeout(15_000),
	});
	const body = await response.json().catch(() => ({}));
	if (response.ok) return body;
	const detail =
		body.error_description ?? body.error?.message ?? body.error ?? "";
	const message = `Tedix answered ${response.status}: ${String(detail).slice(0, 200)}`;
	throw [400, 401, 403].includes(response.status)
		? new RefusedError(message)
		: new Error(message);
}

let discovered;
/** The sign-in endpoints the models address names, read once per process. */
function endpoints() {
	discovered ??= (async () => {
		const resource = await request(RESOURCE_METADATA);
		const issuer = resource.authorization_servers?.[0];
		if (
			resource.resource !== RESOURCE ||
			!resource.scopes_supported?.includes(SCOPE) ||
			!issuer?.startsWith("https://")
		)
			throw new Error("Tedix model sign-in is not available right now");
		const server = await request(
			`${issuer}/.well-known/oauth-authorization-server`,
		);
		if (
			server.issuer !== issuer ||
			!server.code_challenge_methods_supported?.includes("S256") ||
			!server.authorization_endpoint?.startsWith("https://") ||
			!server.token_endpoint?.startsWith("https://")
		)
			throw new Error("Tedix model sign-in is not available right now");
		return server;
	})().catch((error) => {
		discovered = undefined;
		throw error;
	});
	return discovered;
}

/** Accepts only a token for the models address that can do nothing else. */
function credential(tokens, previousRefresh = "") {
	const access = String(tokens.access_token ?? "");
	let claims;
	try {
		claims = JSON.parse(
			Buffer.from(access.split(".")[1], "base64url").toString("utf8"),
		);
	} catch {
		throw new Error("Tedix returned a sign-in that OpenCode cannot read");
	}
	const scopes = [tokens.scope, claims.scope, claims.scp, claims.scopes]
		.flat()
		.filter((scope) => typeof scope === "string")
		.flatMap((scope) => scope.split(/\s+/).filter(Boolean));
	if (!scopes.includes(SCOPE))
		throw new Error(
			"This sign-in does not allow models. Sign in again and select model access on the Tedix page.",
		);
	if (
		![claims.aud].flat().includes(RESOURCE) ||
		scopes.some((scope) => scope !== SCOPE && !PROTOCOL_SCOPES.includes(scope))
	)
		throw new Error("Tedix returned a sign-in that is not only for models");
	const seconds = Number(tokens.expires_in);
	return {
		access,
		refresh: tokens.refresh_token || previousRefresh,
		expires:
			seconds > 0
				? Date.now() + Math.floor(seconds) * 1000
				: Math.floor(Number(claims.exp) || 0) * 1000,
	};
}

async function requestToken(grant) {
	const { token_endpoint } = await endpoints();
	return request(token_endpoint, {
		method: "POST",
		headers: { Accept: "application/json" },
		body: new URLSearchParams({
			client_id: OAUTH_CLIENT_ID,
			resource: RESOURCE,
			...grant,
		}),
	});
}

async function renew({ refresh }) {
	if (!refresh) throw new RefusedError("Sign in to Tedix models again");
	try {
		return credential(
			await requestToken({
				grant_type: "refresh_token",
				refresh_token: refresh,
			}),
			refresh,
		);
	} catch (error) {
		if (!(error instanceof RefusedError)) throw error;
		throw new RefusedError(`Sign in to Tedix models again. ${error.message}`);
	}
}

/** The ids of the models this member may use. */
async function listModels(access) {
	const { data } = await request(`${RESOURCE}/models`, {
		headers: { Authorization: `Bearer ${access}` },
	});
	if (!Array.isArray(data)) throw new Error("Tedix returned no model list");
	return data.map(({ id }) => id).filter((id) => id && typeof id === "string");
}

let replaceSignIn;
/**
 * Starts one browser sign-in (PKCE S256) and waits for its callback. The
 * browser page reports the final outcome, including a refused account.
 */
async function signIn() {
	const { authorization_endpoint } = await endpoints();
	await replaceSignIn?.();
	const verifier = randomBytes(32).toString("base64url");
	const state = randomBytes(32).toString("base64url");
	const redirect = new URL(OAUTH_REDIRECT_URI);
	const { promise, resolve, reject } = Promise.withResolvers();
	let received = false;
	const receive = async ({ searchParams }) => {
		if (searchParams.get("state") !== state)
			throw new Error("This link is not from the current Tedix sign-in");
		if (received) throw new Error("This Tedix sign-in was already used");
		received = true;
		try {
			const code = searchParams.get("code");
			if (!code)
				throw new Error(
					searchParams.get("error_description") ||
						searchParams.get("error") ||
						"The Tedix sign-in was not completed",
				);
			const tokens = credential(
				await requestToken({
					grant_type: "authorization_code",
					code,
					redirect_uri: OAUTH_REDIRECT_URI,
					code_verifier: verifier,
				}),
			);
			// An outage must not discard a valid sign-in; a refusal must explain itself.
			await listModels(tokens.access).catch((error) => {
				if (error instanceof RefusedError) throw error;
			});
			resolve(tokens);
		} catch (error) {
			reject(error);
			throw error;
		}
	};
	const server = createServer(async (incoming, response) => {
		const reply = (status, text) =>
			response
				.writeHead(status, {
					"Content-Type": "text/plain; charset=utf-8",
					"X-Content-Type-Options": "nosniff",
					Connection: "close",
				})
				.end(text);
		const url = new URL(incoming.url ?? "/", redirect);
		if (incoming.method !== "GET" || url.pathname !== redirect.pathname)
			return reply(404, "Not found");
		try {
			await receive(url);
			reply(200, "Signed in to Tedix. Close this page and return to OpenCode.");
		} catch (error) {
			reply(400, `Tedix sign-in failed. ${error.message}`);
		}
	});
	const timer = setTimeout(
		() => reject(new Error("The Tedix sign-in took too long")),
		SIGN_IN_LIFETIME,
	);
	const closed = promise
		.catch(() => {})
		.then(() => {
			clearTimeout(timer);
			return new Promise((done) => server.close(done));
		});
	replaceSignIn = () => {
		reject(new Error("A newer Tedix sign-in replaced this one"));
		server.closeAllConnections();
		return closed;
	};
	server.on("error", reject);
	server.listen(Number(redirect.port), redirect.hostname);
	await Promise.race([
		promise,
		new Promise((listening) => server.once("listening", listening)),
	]).catch((error) => {
		throw error.code === "EADDRINUSE"
			? new Error(
					`Another sign-in is using port ${redirect.port}. Finish or close it, then try again.`,
				)
			: error;
	});
	const url = new URL(authorization_endpoint);
	for (const [key, value] of Object.entries({
		response_type: "code",
		client_id: OAUTH_CLIENT_ID,
		redirect_uri: OAUTH_REDIRECT_URI,
		scope: SCOPE,
		resource: RESOURCE,
		state,
		code_challenge: createHash("sha256").update(verifier).digest("base64url"),
		code_challenge_method: "S256",
	}))
		url.searchParams.set(key, value);
	return { url: url.href, tokens: promise, receive };
}

/** Runs `work` while no other OpenCode process on this machine does. */
async function locked(path, work) {
	mkdirSync(dirname(path), { recursive: true });
	const started = Date.now();
	for (;;) {
		try {
			closeSync(openSync(path, "wx"));
			break;
		} catch (error) {
			if (error.code !== "EEXIST") throw error;
		}
		try {
			// Left by a crash: a renewal ends within 45 seconds.
			if (Date.now() - statSync(path).mtimeMs > 60_000)
				rmSync(path, { force: true });
		} catch {
			// Released meanwhile.
		}
		if (Date.now() - started > 75_000)
			throw new Error("Another OpenCode is still renewing the Tedix sign-in");
		await sleep(100);
	}
	try {
		return await work();
	} finally {
		rmSync(path, { force: true });
	}
}

/** OpenCode 1: the `config` step and `auth` hook of the provider. */
export function inferenceHooks(client) {
	const data = join(
		process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
		"opencode",
	);
	/** OpenCode 1 passes the credential to `loader` only, after models are fixed. */
	const saved = async () => {
		try {
			return JSON.parse(
				process.env.OPENCODE_AUTH_CONTENT ||
					readFileSync(join(data, "auth.json"), "utf8"),
			)[PROVIDER];
		} catch {
			return undefined;
		}
	};
	let renewing;
	/** Kept because a refresh token works once, even if saving its successor fails. */
	let renewed;
	const current = async (read) => {
		const auth = await read();
		if (auth?.type !== "oauth")
			throw new Error(
				"Sign in to Tedix models first: opencode auth login --provider tedix",
			);
		return auth.refresh && auth.refresh === renewed?.from
			? renewed.tokens
			: auth;
	};
	const fresh = ({ expires }) => expires > Date.now() + 60_000;
	const accessToken = async (read) => {
		const auth = await current(read);
		if (fresh(auth)) return auth.access;
		renewing ??= locked(join(data, "tedix-models.lock"), async () => {
			// Another process may have renewed while this one waited.
			const latest = await current(read);
			if (fresh(latest)) return latest.access;
			const tokens = await renew(latest);
			renewed = { from: latest.refresh, tokens };
			await client.auth
				.set({ path: { id: PROVIDER }, body: { type: "oauth", ...tokens } })
				.catch(() => {});
			return tokens.access;
		}).finally(() => {
			renewing = undefined;
		});
		return renewing;
	};
	const ours = (provider) =>
		(provider?.options?.baseURL ?? RESOURCE) === RESOURCE;

	return {
		async config(config) {
			config.provider ??= {};
			const own = config.provider[PROVIDER];
			if (!ours(own)) return;
			let ids = [];
			if ((await saved())?.type === "oauth")
				try {
					// A renewal continues after the wait, so its new token is still saved.
					ids = await Promise.race([
						accessToken(saved).then(listModels),
						sleep(10_000, undefined, { ref: false }).then(() => {
							throw new Error("Tedix did not answer in time");
						}),
					]);
				} catch (error) {
					// Not awaited: OpenCode is still starting.
					void client.app
						?.log({
							body: {
								service: "tedix",
								level: "warn",
								message: `Tedix models are unavailable. ${error.message}`,
							},
						})
						.catch(() => {});
				}
			config.provider[PROVIDER] = {
				name: NAME,
				npm: "@ai-sdk/openai-compatible",
				...own,
				options: { ...own?.options, baseURL: RESOURCE },
				models: {
					...Object.fromEntries(
						ids.map((id) => [
							id,
							{
								name: id,
								tool_call: true,
								attachment: false,
								modalities: { input: ["text"], output: ["text"] },
								limit: LIMIT,
							},
						]),
					),
					...own?.models,
				},
			};
		},
		auth: {
			provider: PROVIDER,
			async loader(read, provider) {
				if (!ours(provider)) return {};
				return {
					// OpenCode needs a key to start; `fetch` replaces it on every request.
					apiKey: "tedix-sign-in",
					async fetch(input, init) {
						const url = input instanceof Request ? input.url : String(input);
						if (!url.startsWith(`${RESOURCE}/`))
							throw new Error("The Tedix models sign-in works only with Tedix");
						const headers = new Headers(
							init?.headers ??
								(input instanceof Request ? input.headers : undefined),
						);
						headers.set("Authorization", `Bearer ${await accessToken(read)}`);
						return fetch(input, { ...init, headers, redirect: "error" });
					},
				};
			},
			methods: [
				{
					type: "oauth",
					label: LABEL,
					async authorize() {
						const { url, tokens } = await signIn();
						return {
							url,
							instructions: INSTRUCTIONS,
							method: "auto",
							callback: () =>
								tokens.then(
									(value) => ({ type: "success", ...value }),
									() => ({ type: "failed" }),
								),
						};
					},
				},
			],
		},
	};
}

/**
 * OpenCode 2: registers the sign-in and the provider. OpenCode stores the
 * tokens, renews them one at a time and adds them to each model request.
 */
export async function setupInference(ctx) {
	let loaded = { ids: [], connection: undefined };
	await ctx.integration.transform((editor) => {
		editor.update(PROVIDER, (integration) => {
			integration.name = NAME;
		});
		editor.method.update({
			integrationID: PROVIDER,
			method: { id: "browser", type: "oauth", label: LABEL },
			async authorize() {
				const { url, tokens, receive } = await signIn();
				const callback = tokens.then((value) => ({
					type: "oauth",
					methodID: "browser",
					...value,
				}));
				// OpenCode may drop an abandoned sign-in without reading its failure.
				callback.catch(() => {});
				return {
					url,
					instructions: INSTRUCTIONS,
					expiresAt: Date.now() + SIGN_IN_LIFETIME,
					mode: "auto",
					callback,
					submit: (pasted) => receive(new URL(pasted)),
				};
			},
			refresh: async (previous) => ({
				...previous,
				...(await renew(previous)),
			}),
		});
	});
	await ctx.provider.transform((editor) => {
		if (!loaded.ids.length) return;
		editor.add({
			info: {
				id: PROVIDER,
				integrationID: PROVIDER,
				name: NAME,
				activation: "auto",
				package: "@opencode/ai/providers/openai-compatible",
				settings: { baseURL: RESOURCE, provider: PROVIDER },
			},
			models: loaded.ids.map((id) => ({
				id,
				modelID: id,
				providerID: PROVIDER,
				name: id,
				capabilities: { tools: true, input: ["text"], output: ["text"] },
				variants: [],
				time: { released: 0 },
				cost: [],
				status: "active",
				enabled: true,
				limit: LIMIT,
			})),
			// Hides the list as soon as another account is active.
			sourceConnection: loaded.connection,
		});
	});

	let turn = 0;
	const reload = async () => {
		const mine = ++turn;
		const next = { ids: [], connection: undefined };
		try {
			next.connection = await ctx.integration.connection.active(PROVIDER);
			const value =
				next.connection &&
				(await ctx.integration.connection.resolve(next.connection));
			if (value?.type === "oauth" && value.access)
				next.ids = await listModels(value.access);
		} catch (error) {
			// Keep the last list through an outage, never after a refusal.
			if (!(error instanceof RefusedError)) return;
		}
		if (mine !== turn || JSON.stringify(next) === JSON.stringify(loaded))
			return;
		loaded = next;
		await ctx.provider.reload();
	};
	const update = () => void reload().catch(() => {});
	update();
	const timer = setInterval(update, 10 * 60_000);
	timer.unref?.();
	return {
		/** Loads the list again when a Tedix models sign-in is added, switched or removed. */
		event(event) {
			if (
				(event.type === "credential.updated" ||
					event.type === "credential.switched") &&
				event.data?.integrationID === PROVIDER
			)
				update();
		},
		close: () => clearInterval(timer),
	};
}
