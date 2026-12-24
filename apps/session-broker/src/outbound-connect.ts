import { descopeFetch } from "@tedix/auth/descope-fetch";
import {
	buildSessionBrokerAuthorizeUrl,
	type SessionBrokerIntent,
} from "@tedix/auth/session-broker";
import { DESCOPE_MANAGEMENT_BASE_URL } from "@tedix/auth/types";
import { trimTrailingSlashes } from "@tedix/auth/utils";
import { decodeUnverifiedJwtClaims } from "@tedix/auth/web";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { noStoreHeaders } from "./broker-response";
import type { BrokerEnv } from "./env";
import { OUTBOUND_CALLBACK_PATH } from "./session-constants";

function outboundFailureRedirect(
	intent: SessionBrokerIntent,
	reason = "provider_unavailable",
): Response {
	const target = new URL(intent.redirectPath, intent.targetOrigin);
	target.searchParams.set("connectError", reason);
	return new Response(null, {
		status: 302,
		headers: noStoreHeaders({ Location: target.toString() }),
	});
}

export async function startOutboundConnect(
	request: Request,
	env: BrokerEnv,
	intent: SessionBrokerIntent,
	refreshToken: string,
): Promise<Response> {
	// This is a rejection precheck, not authority from unverified claims:
	// Descope authenticates the refresh JWT before creating its OAuth flow.
	// A modified subject fails Descope's signature validation, while a genuine
	// different user's central cookie must never write into this named slot.
	if (
		intent.outboundUserId &&
		decodeUnverifiedJwtClaims(refreshToken)?.sub !== intent.outboundUserId
	)
		return outboundFailureRedirect(intent, "account_mismatch");
	const callback = new URL(OUTBOUND_CALLBACK_PATH, request.url);
	callback.searchParams.set("intent", intent.intentId);
	const baseUrl = trimTrailingSlashes(
		env.DESCOPE_BASE_URL || DESCOPE_MANAGEMENT_BASE_URL,
	);
	// Starting a provider flow is not idempotent: descopeFetch bounds each
	// attempt and retries only Descope's pre-execution 429.
	const response = await descopeFetch(
		`${baseUrl}/v1/outbound/oauth/connect`,
		{
			method: "POST",
			headers: {
				Authorization: `Bearer ${env.DESCOPE_PROJECT_ID}:${refreshToken}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				appId: intent.outboundAppId,
				...(intent.tenantId
					? { tenantId: intent.tenantId, tenantLevel: true }
					: {}),
				options: {
					redirectUrl: callback.toString(),
					...(intent.outboundScopes?.length
						? { scopes: intent.outboundScopes }
						: {}),
					...(intent.outboundExternalIdentifier
						? { externalIdentifier: intent.outboundExternalIdentifier }
						: {}),
				},
			}),
		},
		{ idempotent: false },
	).catch(() => null);
	if (!response) return outboundFailureRedirect(intent);
	const body = (await response.json().catch(() => null)) as {
		url?: unknown;
	} | null;
	if (!response.ok || typeof body?.url !== "string") {
		return outboundFailureRedirect(intent);
	}
	try {
		const destination = new URL(body.url);
		if (destination.protocol !== "https:") throw new Error("invalid redirect");
		return new Response(null, {
			status: 302,
			headers: noStoreHeaders({ Location: destination.toString() }),
		});
	} catch {
		return outboundFailureRedirect(intent);
	}
}

export async function consumeOutboundCallback(
	url: URL,
	env: BrokerEnv,
	brokerOrigin: string,
): Promise<Response> {
	const intentId = url.searchParams.get("intent") ?? "";
	try {
		buildSessionBrokerAuthorizeUrl(intentId, brokerOrigin);
	} catch {
		return new Response("Invalid outbound callback\n", { status: 400 });
	}
	const intent = await durableObjectStubByName(
		env.SESSION_INTENTS,
		env,
		intentId,
	).consumeOutbound();
	if (!intent)
		return new Response("Outbound request expired\n", { status: 410 });
	return new Response(null, {
		status: 302,
		headers: noStoreHeaders({
			Location: new URL(intent.redirectPath, intent.targetOrigin).toString(),
		}),
	});
}
