import {
	base64url,
	calculateJwkThumbprint,
	decodeJwt,
	decodeProtectedHeader,
	importJWK,
	jwtVerify,
} from "jose";
import {
	createPersonalAgentIdentityResolver,
	publicPersonalAgentKey,
	type PersonalAgentClientPolicy,
	type PersonalAgentKeyResolverOptions,
} from "./personal-agent-identity";

export type PersonalAgentSessionError =
	| "invalid_session"
	| "session_ended"
	| "version_unsupported";

/** Never carries a token, URL, JOSE exception or fetched response into logs. */
export class PersonalAgentSessionFailure extends Error {
	constructor(readonly code: PersonalAgentSessionError = "invalid_session") {
		super(code);
	}
}

export interface VerifiedPersonalAgentSession {
	clientId: string;
	sessionId: string;
	userId: string;
	agentId?: string;
	version: string;
}

const MAX_TOKEN_BYTES = 16 * 1024;
const ISSUED_AT_CLOCK_SKEW_SECONDS = 60;

function requireValue(condition: unknown): asserts condition {
	if (!condition) throw new PersonalAgentSessionFailure();
}

function identifier(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= 512;
}

export function createPersonalAgentSessionVerifier(
	options: PersonalAgentKeyResolverOptions = {},
) {
	const now = options.now ?? Date.now;
	const resolveIdentity = createPersonalAgentIdentityResolver(options);

	return async function verify(input: {
		request: Request;
		audience: string | readonly string[];
		policy?: PersonalAgentClientPolicy;
		/** Must come from independently validated access-token claims. */
		accessToken?: { value: string; clientId: string };
	}): Promise<VerifiedPersonalAgentSession> {
		const version = input.request.headers.get("Poppy-Version");
		if (!version || !/^1\.(0|[1-9][0-9]*)$/.test(version)) {
			throw new PersonalAgentSessionFailure("version_unsupported");
		}
		try {
			const token = input.request.headers.get("Poppy-Session");
			requireValue(token && token.length <= MAX_TOKEN_BYTES);
			const header = decodeProtectedHeader(token);
			const unverified = decodeJwt(token);
			requireValue(
				header.typ === "poppy-session+jwt" && header.alg === "ES256",
			);
			requireValue(
				typeof header.poppy_dlg === "string" && identifier(unverified.iss),
			);
			const clientId = unverified.iss;
			const delegation = header.poppy_dlg;
			const delegationHeader = decodeProtectedHeader(delegation);
			requireValue(delegationHeader.typ === "poppy-delegation+jwt");
			requireValue(
				["ES256", "PS384"].includes(delegationHeader.alg!) &&
					identifier(delegationHeader.kid),
			);
			const { keys } = await resolveIdentity(
				clientId,
				delegationHeader.kid,
				input.policy,
			);
			const currentDate = new Date(now());
			const { payload: grant } = await jwtVerify(delegation, keys, {
				algorithms: ["ES256", "PS384"],
				issuer: clientId,
				typ: "poppy-delegation+jwt",
				requiredClaims: ["iss", "iat", "exp", "jti", "cnf"],
				currentDate,
			});
			requireValue(Number.isInteger(grant.iat) && Number.isInteger(grant.exp));
			requireValue(
				grant.iat! <= now() / 1000 + ISSUED_AT_CLOCK_SKEW_SECONDS &&
					grant.exp! > grant.iat! &&
					grant.exp! - grant.iat! <= 86400,
			);
			requireValue(identifier(grant.jti));
			const confirmation = grant.cnf as { jwk?: unknown } | undefined;
			const delegated = publicPersonalAgentKey(confirmation?.jwk);
			requireValue(delegated.kty === "EC" && delegated.crv === "P-256");
			requireValue(header.kid === (await calculateJwkThumbprint(delegated)));
			const { payload } = await jwtVerify(
				token,
				await importJWK(delegated, "ES256"),
				{
					algorithms: ["ES256"],
					issuer: clientId,
					typ: "poppy-session+jwt",
					requiredClaims: [
						"iss",
						"aud",
						"sid",
						"sub",
						"htm",
						"htu",
						"iat",
						"jti",
					],
					currentDate,
				},
			);
			requireValue(
				typeof input.audience === "string"
					? payload.aud === input.audience
					: typeof payload.aud === "string" &&
							input.audience.includes(payload.aud),
			);
			requireValue(
				identifier(payload.sid) && /^[A-Za-z0-9_-]+$/.test(payload.sid),
			);
			requireValue(identifier(payload.sub) && identifier(payload.jti));
			requireValue(
				payload.agent_id === undefined || identifier(payload.agent_id),
			);
			requireValue(
				Number.isInteger(payload.iat) &&
					Math.abs(now() / 1000 - payload.iat!) <= ISSUED_AT_CLOCK_SKEW_SECONDS,
			);
			requireValue(payload.iat! <= grant.exp!);
			const target = new URL(input.request.url);
			target.search = "";
			target.hash = "";
			requireValue(
				target.protocol === "https:" &&
					payload.htu === target.href &&
					payload.htm === input.request.method,
			);
			if (input.accessToken) {
				requireValue(input.accessToken.clientId === clientId);
				const authorization = input.request.headers.get("Authorization");
				requireValue(
					authorization &&
						/^(Bearer|DPoP) /i.test(authorization) &&
						authorization.slice(authorization.indexOf(" ") + 1) ===
							input.accessToken.value,
				);
				const hash = base64url.encode(
					new Uint8Array(
						await crypto.subtle.digest(
							"SHA-256",
							new TextEncoder().encode(input.accessToken.value),
						),
					),
				);
				requireValue(payload.ath === hash);
			} else {
				requireValue(
					!input.request.headers.has("Authorization") &&
						payload.ath === undefined,
				);
			}
			return {
				clientId,
				sessionId: payload.sid,
				userId: payload.sub!,
				agentId: payload.agent_id as string | undefined,
				version,
			};
		} catch {
			throw new PersonalAgentSessionFailure();
		}
	};
}
