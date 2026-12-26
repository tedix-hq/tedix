import { execFile } from "node:child_process";
import { loginShell, personEnv } from "./shell";

/**
 * API keys on this Mac, as task sources. A key is one the person saved in the
 * login Keychain from Tedix on this Mac, or else one the app's environment or
 * login shell sets. It is kept in memory and sent only to its own provider.
 */
export type ApiKeyProvider = "anthropic" | "openai";

const PROVIDERS = {
	anthropic: {
		executor: "local-api-anthropic",
		label: "Anthropic API key",
		keyVariable: "ANTHROPIC_API_KEY",
		modelVariable: "ANTHROPIC_MODEL",
	},
	openai: {
		executor: "local-api-openai",
		label: "OpenAI API key",
		keyVariable: "OPENAI_API_KEY",
		modelVariable: "OPENAI_MODEL",
	},
} as const;

export type ApiKeySource = {
	executor: (typeof PROVIDERS)[ApiKeyProvider]["executor"];
	label: string;
	provider: ApiKeyProvider;
	key: string;
	model: string;
};

/** The variables a person's login shell sets, which an app from the Dock lacks. */
function shellVariables(names: string[]): Promise<Record<string, string>> {
	return new Promise((resolve) => {
		const script = names
			.map((name) => `printf '<${name}>%s</${name}>' "\${${name}}"`)
			.join(";");
		execFile(
			loginShell(),
			["-lic", script],
			{ timeout: 8000, env: personEnv() },
			(_error, stdout) => {
				const found: Record<string, string> = {};
				for (const name of names) {
					const value = new RegExp(`<${name}>([^<]*)</${name}>`).exec(
						String(stdout),
					)?.[1];
					if (value) found[name] = value.trim();
				}
				resolve(found);
			},
		).stdin?.end();
	});
}

/** The Keychain service name of the keys a person adds in Tedix on this Mac. */
const KEYCHAIN_SERVICE = "Tedix AI key";
/** The characters provider keys use; anything else is refused before it reaches `security`. */
const KEY_PATTERN = /^[A-Za-z0-9_-]{20,400}$/;
export const keychainAvailable = process.platform === "darwin";

/** Runs macOS `security`; `input` goes to its stdin, never its arguments. */
function security(
	args: string[],
	input?: string,
): Promise<{ ok: boolean; stdout: string }> {
	return new Promise((resolve) => {
		const child = execFile(
			"/usr/bin/security",
			args,
			{ timeout: 10_000 },
			(error, stdout) => resolve({ ok: !error, stdout: String(stdout) }),
		);
		child.stdin?.end(input);
	});
}

/**
 * The key saved in this Mac's login Keychain for `provider`. It never lands in
 * a file of Tedix's; only Keychain Access and this app's `security` calls see it.
 */
export async function keychainKey(
	provider: ApiKeyProvider,
): Promise<string | undefined> {
	if (!keychainAvailable) return undefined;
	const { ok, stdout } = await security([
		"find-generic-password",
		"-s",
		KEYCHAIN_SERVICE,
		"-a",
		provider,
		"-w",
	]);
	const key = stdout.trim();
	return ok && KEY_PATTERN.test(key) ? key : undefined;
}

/** The providers with a key in this Mac's Keychain. */
export async function keychainProviders(): Promise<ApiKeyProvider[]> {
	const found: ApiKeyProvider[] = [];
	for (const provider of Object.keys(PROVIDERS) as ApiKeyProvider[])
		if (await keychainKey(provider)) found.push(provider);
	return found;
}

export const apiKeyLabel = (provider: ApiKeyProvider) =>
	PROVIDERS[provider].label;

/** The last four characters, the only part of a key Tedix shows. */
export const keyHint = (key: string) => `…${key.slice(-4)}`;

/**
 * Checks the key with its provider, then saves it in the login Keychain,
 * replacing an earlier one. Returns why it was not saved, or undefined.
 */
export async function saveKeychainKey(
	provider: ApiKeyProvider,
	key: string,
): Promise<string | undefined> {
	const name = provider === "anthropic" ? "Anthropic" : "OpenAI";
	if (!keychainAvailable)
		return "Saving keys needs the macOS Keychain. Set the key in your shell instead.";
	if (!KEY_PATTERN.test(key))
		return `That doesn’t look like an ${name} API key. Copy the whole key and try again.`;
	let model: string | undefined;
	try {
		model = await newestModel(provider, key);
	} catch {
		return `Tedix couldn’t check this key with ${name}, so it isn’t saved. Check your internet connection, or try again in a few minutes.`;
	}
	if (!model)
		return `${name} didn’t accept this key. Check it in your ${name} account, then try again.`;
	const { ok } = await security(
		["-i"],
		`add-generic-password -U -s "${KEYCHAIN_SERVICE}" -a "${provider}" -l "Tedix: ${PROVIDERS[provider].label}" -w "${key}"\n`,
	);
	return ok
		? undefined
		: "The Keychain didn’t save the key. Unlock your login keychain and try again.";
}

export async function removeKeychainKey(
	provider: ApiKeyProvider,
): Promise<boolean> {
	if (!keychainAvailable) return false;
	await security([
		"delete-generic-password",
		"-s",
		KEYCHAIN_SERVICE,
		"-a",
		provider,
	]);
	return !(await keychainKey(provider));
}

/**
 * Keys a task on this Mac can run on: one saved in the Keychain first, else
 * one the app's or login shell's environment sets.
 */
export async function findApiKeySources(): Promise<ApiKeySource[]> {
	const names = Object.values(PROVIDERS).flatMap((p) => [
		p.keyVariable,
		p.modelVariable,
	]);
	const fromShell =
		process.platform === "win32" ? {} : await shellVariables(names);
	const value = (name: string) =>
		process.env[name]?.trim() || fromShell[name] || undefined;
	const found: ApiKeySource[] = [];
	for (const provider of Object.keys(PROVIDERS) as ApiKeyProvider[]) {
		const spec = PROVIDERS[provider];
		const key = (await keychainKey(provider)) ?? value(spec.keyVariable);
		if (!key) continue;
		// The model is the person's choice in ANTHROPIC_MODEL or OPENAI_MODEL,
		// else the provider's newest one this key can use.
		const model =
			value(spec.modelVariable) ??
			(await newestModel(provider, key).catch(() => undefined));
		if (!model) continue;
		found.push({
			executor: spec.executor,
			label: `${spec.label} (${model.slice(0, 60)})`,
			provider,
			key,
			model,
		});
	}
	return found;
}

/**
 * The newest chat model the key lists; a key the provider refuses gives none.
 * Throws when the provider can't be reached or can't answer.
 */
async function newestModel(
	provider: ApiKeyProvider,
	key: string,
): Promise<string | undefined> {
	const anthropic = provider === "anthropic";
	const response = await fetch(
		anthropic
			? "https://api.anthropic.com/v1/models"
			: "https://api.openai.com/v1/models",
		{
			headers: anthropic
				? { "x-api-key": key, "anthropic-version": "2023-06-01" }
				: { Authorization: `Bearer ${key}` },
			redirect: "error",
			signal: AbortSignal.timeout(10_000),
		},
	);
	if (response.status === 401 || response.status === 403) return undefined;
	if (!response.ok) throw new Error(`Listing models: ${response.status}`);
	const { data } = (await response.json()) as {
		data?: { id?: unknown; created?: unknown }[];
	};
	const models = (data ?? []).filter(
		(model): model is { id: string; created?: number } =>
			typeof model.id === "string" &&
			(anthropic || model.id.startsWith("gpt-")),
	);
	// Anthropic lists newest first; OpenAI's list carries a creation time.
	if (!anthropic)
		models.sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0));
	return models[0]?.id;
}

const text = (value: unknown) => (typeof value === "string" ? value : "");

/** One question to the provider's API with the person's own key. */
export async function askApiKeyModel(
	source: Pick<ApiKeySource, "provider" | "key" | "model">,
	content: string,
	signal: AbortSignal,
): Promise<string> {
	const anthropic = source.provider === "anthropic";
	const response = await fetch(
		anthropic
			? "https://api.anthropic.com/v1/messages"
			: "https://api.openai.com/v1/chat/completions",
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...(anthropic
					? { "x-api-key": source.key, "anthropic-version": "2023-06-01" }
					: { Authorization: `Bearer ${source.key}` }),
			},
			body: JSON.stringify(
				anthropic
					? {
							model: source.model,
							max_tokens: 4096,
							messages: [{ role: "user", content }],
						}
					: { model: source.model, messages: [{ role: "user", content }] },
			),
			redirect: "error",
			signal,
		},
	);
	// Provider errors may echo key fragments. Only our own text goes into task history.
	if (!response.ok) {
		const provider = anthropic ? "Anthropic" : "OpenAI";
		switch (response.status) {
			case 401:
			case 403:
				throw new Error(
					`${provider} denied access. Check that the API key on this Mac can use this model, then reopen the folder.`,
				);
			case 404:
				throw new Error(
					`${provider} couldn’t find this model. Check your model choice or use a different agent.`,
				);
			case 429:
				throw new Error(
					`${provider} reached a usage limit. Check your account limits or try again later.`,
				);
			default:
				throw new Error(
					`${provider} couldn’t complete the task (error ${response.status}). Try again later or choose another agent.`,
				);
		}
	}
	const body = (await response.json().catch(() => ({}))) as {
		content?: { type?: string; text?: unknown }[];
		choices?: { message?: { content?: unknown } }[];
	};
	const reply = anthropic
		? (body.content ?? [])
				.filter((part) => part.type === "text")
				.map((part) => text(part.text))
				.join("")
		: text(body.choices?.[0]?.message?.content);
	if (!reply.trim()) throw new Error("The model returned no text.");
	return reply;
}
