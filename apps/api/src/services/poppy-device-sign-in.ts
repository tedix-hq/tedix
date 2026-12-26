import { issueInitialPersonalAgentTokens } from "@tedix/auth/personal-agent-issuer";
import {
	createPersonalAgentDeviceGrant,
	findPersonalAgentDeviceConsent,
	getPersonalAgentDeviceGrant,
	recordPersonalAgentDevicePoll,
} from "@tedix/db/queries/personal-agent-sessions";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	makePoppyConsent,
	POPPY_CONSENT_LIFETIME,
	readPoppyConsent,
} from "./poppy-direct-sign-in";
import {
	authenticatePoppyClient,
	claimPoppyProof,
	type ClientAssertion,
	type PoppyIssuerContext,
} from "./poppy-issuer";

const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const POLL_INTERVAL = 5;

export async function beginPoppyDeviceSignIn(
	env: CloudflareEnv,
	context: PoppyIssuerContext,
	client: ClientAssertion,
	form: URLSearchParams,
) {
	const { clientId, clientName } = await authenticatePoppyClient(
		env,
		context,
		client,
	);
	const resources = form.getAll("resource");
	if (resources.length > 1) return { error: "invalid_target" } as const;
	form.set("resource", resources[0] ?? context.issuer.resources[0]);
	for (let attempt = 0; attempt < 3; attempt++) {
		const deviceCode = crypto.randomUUID() + crypto.randomUUID();
		const deviceDigest = await sha256Hex(deviceCode);
		const userCode = Array.from(
			crypto.getRandomValues(new Uint8Array(8)),
			(byte) => USER_CODE_ALPHABET[byte % USER_CODE_ALPHABET.length],
		).join("");
		const consent = await makePoppyConsent(
			env,
			context,
			{ clientId, clientName, deviceDigest },
			form,
		);
		if (consent.error) return { error: consent.error } as const;
		const now = Date.now();
		const created = await createPersonalAgentDeviceGrant(
			context.db,
			{
				organizationId: context.organizationId,
				deviceDigest,
				userDigest: await sha256Hex(userCode),
				clientId,
				consent: consent.token,
				expiresAt: consent.expiresAt * 1000,
				nextPollAt: now,
				pollInterval: POLL_INTERVAL,
			},
			now,
		);
		if (created) {
			return {
				device_code: deviceCode,
				user_code: `${userCode.slice(0, 4)}-${userCode.slice(4)}`,
				// Agents show this link only on the issuer's host or the
				// organization's domain, so it is not the Tedix OS address.
				verification_uri: `${context.issuer.issuer}/device`,
				expires_in: POPPY_CONSENT_LIFETIME,
				interval: POLL_INTERVAL,
			};
		}
	}
	return { error: "temporarily_unavailable" } as const;
}

/** The Tedix OS page where a person enters the code their agent shows. */
export function poppyDevicePage(env: CloudflareEnv, organizationId: string) {
	const page = new URL("/oauth/consent", env.OS_URL);
	page.searchParams.set("poppy_org", organizationId);
	page.searchParams.set("poppy_device", "1");
	return page.href;
}

async function readPoppyDeviceConsent(
	context: PoppyIssuerContext,
	code: string,
) {
	const normalized = code.toUpperCase().replace(/[-\s]/g, "");
	if (!/^[A-HJ-NP-Z2-9]{8}$/.test(normalized)) return undefined;
	return findPersonalAgentDeviceConsent(
		context.db,
		context.organizationId,
		await sha256Hex(normalized),
		Date.now(),
	);
}

/** Open the request a sign-in link carries or a device code names. */
export async function openPoppyRequest(
	env: CloudflareEnv,
	context: PoppyIssuerContext,
	input: { token: string } | { userCode: string },
) {
	const token =
		"token" in input
			? input.token
			: await readPoppyDeviceConsent(context, input.userCode);
	return token ? readPoppyConsent(env, context, token) : null;
}

export async function exchangePoppyDeviceCode(
	env: CloudflareEnv,
	context: PoppyIssuerContext,
	input: ClientAssertion & { code: string; resources: string[] },
) {
	const { clientId } = await authenticatePoppyClient(env, context, input);
	const key = {
		organizationId: context.organizationId,
		deviceDigest: await sha256Hex(input.code),
		clientId,
	};
	const grant = await getPersonalAgentDeviceGrant(context.db, key);
	if (!grant) return { error: "invalid_grant" } as const;
	const now = Date.now();
	if (grant.expiresAt <= now) return { error: "expired_token" } as const;
	if (grant.decidedAt === null) {
		const tooSoon = grant.nextPollAt > now;
		const pollInterval = grant.pollInterval + (tooSoon ? 5 : 0);
		const recorded = await recordPersonalAgentDevicePoll(context.db, {
			...key,
			now,
			pollInterval,
			nextPollAt: now + pollInterval * 1000,
			previousNextPollAt: grant.nextPollAt,
		});
		return {
			error: tooSoon || !recorded ? "slow_down" : "authorization_pending",
		} as const;
	}
	if (!grant.subject) return { error: "access_denied" } as const;
	const request = await readPoppyConsent(env, context, grant.consent);
	if (
		!request ||
		!("deviceDigest" in request) ||
		request.deviceDigest !== key.deviceDigest ||
		request.clientId !== clientId
	) {
		return { error: "invalid_grant" } as const;
	}
	const [resource] = request.resources;
	if (
		!resource ||
		input.resources.length > 1 ||
		input.resources.some((target) => target !== resource)
	) {
		return { error: "invalid_target" } as const;
	}
	const tokens = await issueInitialPersonalAgentTokens(
		env.SECRETS_MASTER_KEY,
		context.issuer,
		{
			id: request.jti,
			subject: grant.subject,
			clientId,
			resource,
			scope: request.scopes.join(" "),
			claim: (refreshExpiresAt) =>
				claimPoppyProof(context, ["device", request.jti], request.exp, {
					id: request.jti,
					expiresAt: refreshExpiresAt * 1000,
				}),
		},
	);
	return { tokens };
}
