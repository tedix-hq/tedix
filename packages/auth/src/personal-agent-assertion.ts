import { decodeJwt, decodeProtectedHeader, jwtVerify } from "jose";
import {
	createPersonalAgentIdentityResolver,
	type PersonalAgentClientPolicy,
	type PersonalAgentKeyResolverOptions,
} from "./personal-agent-identity";

const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
export const PERSONAL_AGENT_ASSERTION_ALGORITHMS = ["ES256", "PS384"];
const MAX_ASSERTION_LENGTH = 16 * 1024;
const MAX_LIFETIME_SECONDS = 300;

export class PersonalAgentAssertionFailure extends Error {
	readonly code = "invalid_client";

	constructor() {
		super("invalid_client");
	}
}

function requireAssertion(condition: unknown): asserts condition {
	if (!condition) throw new PersonalAgentAssertionFailure();
}

interface AssertionClaim {
	issuer: string;
	clientId: string;
	jti: string;
	/** Unix time in seconds. */
	expiresAt: number;
}

export function createPersonalAgentAssertionVerifier(
	options: PersonalAgentKeyResolverOptions,
) {
	const resolveIdentity = createPersonalAgentIdentityResolver(options);
	const now = options.now ?? Date.now;

	return async function verify(input: {
		/** The exact RFC 8414 issuer from trusted tenant configuration. */
		issuer: string;
		/** Atomically claim (issuer, clientId, jti) across all issuer instances. */
		claimAssertion: (claim: AssertionClaim) => Promise<boolean>;
		assertion: string;
		assertionType: string;
		clientId?: string;
		policy?: PersonalAgentClientPolicy;
	}): Promise<{ clientId: string; clientName?: string }> {
		try {
			requireAssertion(
				input.assertionType === ASSERTION_TYPE &&
					input.assertion.length <= MAX_ASSERTION_LENGTH,
			);
			const header = decodeProtectedHeader(input.assertion);
			requireAssertion(
				typeof header.alg === "string" &&
					PERSONAL_AGENT_ASSERTION_ALGORITHMS.includes(header.alg) &&
					(header.kid === undefined ||
						(typeof header.kid === "string" &&
							header.kid.length > 0 &&
							header.kid.length <= 512)),
			);
			const {
				sub: clientId,
				iss,
				aud,
				iat,
				exp,
				jti,
			} = decodeJwt(input.assertion);
			const currentSeconds = now() / 1000;
			requireAssertion(
				typeof clientId === "string" &&
					clientId.length > 0 &&
					iss === clientId &&
					(input.clientId === undefined || input.clientId === clientId) &&
					aud === input.issuer &&
					typeof jti === "string" &&
					jti.length > 0 &&
					jti.length <= 512 &&
					typeof iat === "number" &&
					Number.isFinite(iat) &&
					iat <= currentSeconds &&
					typeof exp === "number" &&
					exp > currentSeconds &&
					exp - iat <= MAX_LIFETIME_SECONDS,
			);
			const { keys, metadata } = await resolveIdentity(
				clientId,
				header.kid,
				input.policy,
			);
			await jwtVerify(input.assertion, keys, {
				algorithms: PERSONAL_AGENT_ASSERTION_ALGORITHMS,
				issuer: metadata.clientId,
				currentDate: new Date(now()),
			});
			requireAssertion(
				await input.claimAssertion({
					issuer: input.issuer,
					clientId,
					jti,
					expiresAt: exp,
				}),
			);
			return { clientId, clientName: metadata.clientName };
		} catch {
			throw new PersonalAgentAssertionFailure();
		}
	};
}
