import { decodeJwt, decodeProtectedHeader, jwtVerify } from "jose";
import {
	createPersonalAgentKeyResolver,
	type PersonalAgentClientPolicy,
	type PersonalAgentKeyResolverOptions,
} from "./personal-agent-identity";

const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
const ALGORITHMS = ["ES256", "PS384"];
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

export function createPersonalAgentAssertionVerifier(
	options: PersonalAgentKeyResolverOptions & {
		/** The exact RFC 8414 issuer for this tenant, from trusted server configuration. */
		issuer: string;
		/** Atomically claim (issuer, clientId, jti) across all issuer instances until expiresAt. */
		claimAssertion: (claim: {
			issuer: string;
			clientId: string;
			jti: string;
			/** Unix time in seconds. */
			expiresAt: number;
		}) => Promise<boolean>;
	},
) {
	const resolveKeys = createPersonalAgentKeyResolver(options);
	const now = options.now ?? Date.now;

	return async function verify(input: {
		assertion: string;
		assertionType: string;
		clientId?: string;
		policy?: PersonalAgentClientPolicy;
	}): Promise<string> {
		try {
			requireAssertion(
				input.assertionType === ASSERTION_TYPE &&
					input.assertion.length <= MAX_ASSERTION_LENGTH,
			);
			const header = decodeProtectedHeader(input.assertion);
			requireAssertion(
				typeof header.alg === "string" &&
					ALGORITHMS.includes(header.alg) &&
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
					aud === options.issuer &&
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
			const keys = await resolveKeys(clientId, header.kid, input.policy);
			await jwtVerify(input.assertion, keys, {
				algorithms: ALGORITHMS,
				currentDate: new Date(now()),
			});
			requireAssertion(
				await options.claimAssertion({
					issuer: options.issuer,
					clientId,
					jti,
					expiresAt: exp,
				}),
			);
			return clientId;
		} catch {
			throw new PersonalAgentAssertionFailure();
		}
	};
}
