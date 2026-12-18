import { randomUUID } from "node:crypto";
import { dialog, type MessageBoxOptions, type Session } from "electron";
import { windowState } from "./desktop-window-state";
import type {
	OrganizationRunnerPolicy,
	RunnerPolicyRevision,
	RunnerProviderApiKey,
} from "@tedix/api-contract/schemas/runner-policy";
import {
	addCustomModel,
	providerKeyId,
	providerKeyInstanceSecretName,
	setProviderKey,
} from "@tedix/api-contract/utils/runner-providers";
import {
	apiKeyLabel,
	keychainKey,
	keychainProviders,
	keyHint,
	removeKeychainKey,
	type ApiKeyProvider,
} from "./local-api-keys";
import { log } from "./log";
import { saveSettings, settings } from "./setup-runtime";

/**
 * After the person signs in, keys saved in this Mac's Keychain can move to the
 * organization. Tedix asks first; on yes each key becomes an encrypted
 * organization secret and an own-key provider, then leaves the Keychain, so
 * there is one place it lives. On no it stays on this Mac and is not offered
 * again. The calls go through the signed-in Tedix OS page's own session, as
 * the person, so the organization's access rules decide.
 */
export class OsCallError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}

async function osCall<T>(
	session: Session,
	origin: string,
	path: string,
	input: object,
): Promise<T> {
	const response = await session.fetch(`${origin}/api/rpc/${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ json: input }),
		credentials: "include",
		cache: "no-store",
		redirect: "error",
		signal: AbortSignal.timeout(60_000),
	});
	const body = (await response.json().catch(() => null)) as {
		json?: unknown;
	} | null;
	const payload = body?.json;
	const isObject =
		payload !== null && typeof payload === "object" && !Array.isArray(payload);
	if (!response.ok) {
		const error = isObject ? (payload as Record<string, unknown>) : {};
		throw new OsCallError(
			typeof error.code === "string" ? error.code : String(response.status),
			typeof error.message === "string"
				? error.message
				: `Tedix answered ${response.status}`,
		);
	}
	if (!isObject)
		throw new OsCallError(
			"BAD_RESPONSE",
			`Tedix sent an invalid ${path} reply`,
		);
	return payload as T;
}

const VENDOR_NAMES: Record<ApiKeyProvider, string> = {
	anthropic: "Anthropic",
	openai: "OpenAI",
};

type Moved = { provider: ApiKeyProvider; hint: string };

/** Moves one key; returns why it stayed on this Mac, or undefined. */
export async function moveKey(
	session: Session,
	origin: string,
	organizationId: string,
	provider: ApiKeyProvider,
	key: string,
): Promise<string | undefined> {
	const instance = randomUUID();
	const apiKey: RunnerProviderApiKey = {
		vendor: provider,
		secretRef: providerKeyInstanceSecretName(instance),
	};
	const { id: secretId } = await osCall<{ id?: unknown }>(
		session,
		origin,
		"secrets/set",
		{
			organizationId,
			name: apiKey.secretRef,
			value: key,
		},
	);
	if (typeof secretId !== "string")
		throw new OsCallError("BAD_RESPONSE", "Tedix did not return a secret ID");
	const dropSecret = () =>
		osCall(session, origin, "secrets/delete", {
			organizationId,
			secretId,
		}).catch(() => {
			log(`keys: could not remove the unused ${provider} secret`);
		});
	// An unanswered save may still have landed and use the secret: keep it then.
	let saving = false;
	try {
		const test = await osCall<{
			ok: boolean;
			model: string | null;
			error?: string;
		}>(session, origin, "dispatcherHealth/testProviderKey", { apiKey });
		if (!test.ok) {
			await dropSecret();
			return `${VENDOR_NAMES[provider]} refused the test call${test.error ? `: ${test.error}` : ""}.`;
		}
		// A revision saved meanwhile by someone else: read again and retry once.
		for (let attempt = 0; ; attempt++) {
			const { current, inherited } = await osCall<{
				current: RunnerPolicyRevision | null;
				inherited?: OrganizationRunnerPolicy;
			}>(session, origin, "dispatcherHealth/getRunnerPolicy", {});
			const policy = current?.policy ?? inherited;
			if (!policy) throw new Error("The organization's providers didn’t load.");
			const id = `${providerKeyId(provider)}-${instance}`;
			let next = setProviderKey(policy, {
				id,
				name: VENDOR_NAMES[provider],
				apiKey,
				enabled: true,
			});
			if (test.model) next = addCustomModel(next, id, test.model);
			try {
				saving = true;
				await osCall(session, origin, "dispatcherHealth/setRunnerPolicy", {
					expectedRevision: current?.revision ?? 0,
					policy: next,
					reason: `Moved ${VENDOR_NAMES[provider]} key from Tedix on this Mac`,
				});
				return undefined;
			} catch (error) {
				if (!(error instanceof OsCallError) || error.code === "BAD_RESPONSE")
					throw error;
				saving = false;
				if (attempt > 0 || error.code !== "CONFLICT") throw error;
			}
		}
	} catch (error) {
		if (!saving) await dropSecret();
		throw error;
	}
}

let offering = false;

/** A message over the Tedix window when it shows, else on its own. */
function ask(options: MessageBoxOptions) {
	const window = windowState.mainWindow;
	return window && !window.isDestroyed() && window.isVisible()
		? dialog.showMessageBox(window, options)
		: dialog.showMessageBox(options);
}

/**
 * Offers the Keychain's keys to the organization signed in on `origin`. Runs
 * once at a time; keys the person chose to keep are not offered again.
 */
export async function offerKeysToOrganization(
	session: Session,
	origin: string,
): Promise<void> {
	if (offering) return;
	offering = true;
	try {
		const kept = new Set(settings().keysKeptOnThisMac ?? []);
		const keys: Array<{ provider: ApiKeyProvider; key: string }> = [];
		for (const provider of await keychainProviders()) {
			const key = !kept.has(provider) && (await keychainKey(provider));
			if (key) keys.push({ provider, key });
		}
		if (!keys.length) return;
		const context = await osCall<{
			organization: { id: string; name: string };
		}>(session, origin, "userSettings/getContext", {});
		const organization = context.organization;
		const list = keys
			.map(({ provider, key }) => `${apiKeyLabel(provider)} ${keyHint(key)}`)
			.join("\n");
		const { response } = await ask({
			type: "question",
			message: `Move your API keys to ${organization.name}?`,
			detail: `These keys are saved in this Mac’s Keychain:\n${list}\n\nMove them to make them available to ${organization.name}. Tedix will encrypt them and show only the last characters of each key. Chat and tasks in the organization can then use them, and Tedix removes them from this Mac.\n\nIf you keep them on this Mac, only tasks on this Mac can use them and Tedix won’t ask again.`,
			buttons: [`Move to ${organization.name}`, "Keep on this Mac"],
			defaultId: 0,
			cancelId: 1,
		});
		if (response !== 0) {
			saveSettings({
				keysKeptOnThisMac: [...kept, ...keys.map(({ provider }) => provider)],
			});
			log(`keys: kept ${keys.length} key(s) on this Mac`);
			return;
		}
		const moved: Moved[] = [];
		const stayed: string[] = [];
		for (const { provider, key } of keys) {
			const name = VENDOR_NAMES[provider];
			try {
				const why = await moveKey(
					session,
					origin,
					organization.id,
					provider,
					key,
				);
				if (why) {
					stayed.push(`${name}: ${why}`);
					continue;
				}
			} catch (error) {
				const code = error instanceof OsCallError ? error.code : "";
				stayed.push(
					code === "FORBIDDEN" || code === "UNAUTHORIZED"
						? `${name}: only an owner or admin of ${organization.name} can add keys.`
						: `${name}: Tedix couldn’t save the key. Try again from Tedix on this Mac later.`,
				);
				log(`keys: ${provider} key not moved (${code || "error"})`);
				continue;
			}
			moved.push({ provider, hint: keyHint(key) });
			if (!(await removeKeychainKey(provider)))
				stayed.push(
					`${name}: the key is now in ${organization.name}, but this Mac’s Keychain still has a copy. Remove “Tedix: ${apiKeyLabel(provider)}” in Keychain Access.`,
				);
		}
		log(`keys: moved ${moved.length} key(s), ${stayed.length} not moved`);
		await ask({
			type: stayed.length ? "warning" : "info",
			message: moved.length
				? `Moved ${moved.map(({ provider, hint }) => `${VENDOR_NAMES[provider]} ${hint}`).join(" and ")} to ${organization.name}`
				: `Your keys stayed on this Mac`,
			detail: [
				moved.length
					? `See them in Settings > Providers in Tedix. Owners and admins can replace or remove them there.`
					: "",
				...stayed,
			]
				.filter(Boolean)
				.join("\n\n"),
		});
	} catch {
		log("keys: could not offer the Keychain keys to the organization");
	} finally {
		offering = false;
	}
}
