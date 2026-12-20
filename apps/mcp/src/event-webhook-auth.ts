import { MACHINE_COMMAND_ENDED_EVENT } from "@tedix/api-contract/schemas/mcp-events";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	type authorizeEventCaller,
	EventAccessDeniedError,
	eventAuthorizationError,
	type EventCallerCredential,
} from "./interaction-event-auth";
import { INTERACTION_REPLY_EVENT } from "./interaction-event-definition";
import { InteractionEventError } from "./mcp-events-errors";
import { eventReadScopes } from "./work-event-arguments";
import {
	isPollableEvent,
	type PollableEventName,
} from "./work-event-definitions";

type SubscriberAuthorizer = { authorize: typeof authorizeEventCaller };

// Sealed credential: only this Worker can open what it stored through the API.
export type SealedCredential = { authorization: string; secret: string };

function base64Url(bytes: Uint8Array): string {
	return btoa(String.fromCharCode(...bytes))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array {
	return Uint8Array.from(
		atob(value.replaceAll("-", "+").replaceAll("_", "/")),
		(c) => c.charCodeAt(0),
	);
}

async function sealingKey(env: CloudflareEnv): Promise<CryptoKey> {
	const material = (env as { PLATFORM_SERVICE_TOKEN?: string })
		.PLATFORM_SERVICE_TOKEN;
	if (!material || material.length < 16)
		throw new Error("Event webhook sealing key unavailable");
	const base = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(material),
		"HKDF",
		false,
		["deriveKey"],
	);
	return crypto.subtle.deriveKey(
		{
			name: "HKDF",
			hash: "SHA-256",
			salt: new TextEncoder().encode("tedix-mcp-event-webhooks"),
			info: new TextEncoder().encode("sealed-credential/v1"),
		},
		base,
		{ name: "AES-GCM", length: 256 },
		false,
		["encrypt", "decrypt"],
	);
}

/** Bound to one subscription and organization: a row cannot borrow another's. */
export async function sealCredential(
	env: CloudflareEnv,
	binding: { id: string; organizationId: string },
	credential: SealedCredential,
): Promise<string> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ciphertext = await crypto.subtle.encrypt(
		{
			name: "AES-GCM",
			iv,
			additionalData: new TextEncoder().encode(
				`${binding.id}:${binding.organizationId}`,
			),
		},
		await sealingKey(env),
		new TextEncoder().encode(JSON.stringify(credential)),
	);
	return `v1.${base64Url(iv)}.${base64Url(new Uint8Array(ciphertext))}`;
}

export async function openCredential(
	env: CloudflareEnv,
	binding: { id: string; organizationId: string },
	sealed: string,
): Promise<SealedCredential> {
	const [version, iv, ciphertext] = sealed.split(".");
	if (version !== "v1" || !iv || !ciphertext)
		throw new Error("Unknown sealed credential");
	const plain = await crypto.subtle.decrypt(
		{
			name: "AES-GCM",
			iv: fromBase64Url(iv),
			additionalData: new TextEncoder().encode(
				`${binding.id}:${binding.organizationId}`,
			),
		},
		await sealingKey(env),
		fromBase64Url(ciphertext),
	);
	const parsed: unknown = JSON.parse(new TextDecoder().decode(plain));
	if (
		!isRecord(parsed) ||
		typeof parsed.authorization !== "string" ||
		typeof parsed.secret !== "string"
	)
		throw new Error("Invalid sealed credential");
	return { authorization: parsed.authorization, secret: parsed.secret };
}

async function subscriptionId(parts: unknown[]): Promise<string> {
	const digest = new Uint8Array(
		await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(JSON.stringify(parts)),
		),
	);
	return `evsub_${Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function sortedArguments(args: Record<string, string>): [string, string][] {
	return Object.entries(args).sort(([a], [b]) => a.localeCompare(b));
}

type LedgerWebhookEventName = Exclude<
	PollableEventName,
	| typeof INTERACTION_REPLY_EVENT
	| "lane.requested"
	| typeof MACHINE_COMMAND_ENDED_EVENT
>;

export function eventName(
	params: Record<string, unknown>,
): LedgerWebhookEventName {
	if (!isPollableEvent(params.name) || params.name === INTERACTION_REPLY_EVENT)
		throw InteractionEventError.unknownEvent();
	if (
		params.name === "lane.requested" ||
		params.name === MACHINE_COMMAND_ENDED_EVENT
	)
		throw InteractionEventError.webhookUnsupported();
	return params.name;
}

export async function authorizeSubscriber(
	env: CloudflareEnv,
	caller: Omit<EventCallerCredential, "organizationId">,
	name: LedgerWebhookEventName,
	organizationId: string,
	dependencies: SubscriberAuthorizer,
	requireWebhooks: boolean,
) {
	let authority: Awaited<ReturnType<typeof authorizeEventCaller>>;
	try {
		authority = await dependencies.authorize(
			env,
			{ ...caller, organizationId },
			eventReadScopes(name),
			{ requireWebhooks },
		);
	} catch (error) {
		throw eventAuthorizationError(
			error,
			"Current human OAuth access to this organization and event is required",
		);
	}
	if (authority.organizationId !== organizationId)
		throw InteractionEventError.forbidden("Organization not selected");
	return authority;
}

export async function subscriptionIdFor(
	owner: string,
	caller: Omit<EventCallerCredential, "organizationId">,
	name: LedgerWebhookEventName,
	args: Record<string, string>,
	url: string,
): Promise<string> {
	return subscriptionId([
		owner,
		caller.mcpUrl,
		args.organization_id,
		name,
		sortedArguments(args),
		url,
	]);
}

export async function authorizeWebhookDelivery(
	env: CloudflareEnv,
	sub: { mcpUrl: string; organizationId: string; ownerSubject: string },
	credential: SealedCredential,
	name: PollableEventName,
	now: number,
	dependencies: SubscriberAuthorizer,
) {
	const authority = await dependencies.authorize(
		env,
		{
			authorization: credential.authorization,
			mcpUrl: sub.mcpUrl,
			organizationId: sub.organizationId,
		},
		eventReadScopes(name),
		{ requireWebhooks: true },
	);
	if (
		authority.organizationId !== sub.organizationId ||
		authority.owner !== sub.ownerSubject ||
		authority.expiresAt <= now
	)
		throw new EventAccessDeniedError("authority changed");
	return authority.client;
}
