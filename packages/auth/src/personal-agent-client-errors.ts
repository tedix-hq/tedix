export type PersonalAgentClientErrorCode =
	| "invalid_client_id"
	| "invalid_signing_key"
	| "invalid_company"
	| "invalid_request";

/** Never carries key material, tokens or fetched bodies into the message. */
export class PersonalAgentClientError extends Error {
	constructor(readonly code: PersonalAgentClientErrorCode) {
		super(code);
	}
}
