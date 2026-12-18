export type ExternalAgentIdentityErrorReason =
	| "binding_conflict"
	| "active_work_item_attempt"
	| "credential_inactive"
	| "credential_not_found"
	| "immutable_session_conflict"
	| "principal_inactive"
	| "principal_not_found"
	| "review_conflict"
	| "review_not_found"
	| "knowledge_disposition_conflict"
	| "knowledge_disposition_required"
	| "session_ended"
	| "session_not_found"
	| "wrong_org";

export class ExternalAgentIdentityError extends Error {
	constructor(
		readonly reason: ExternalAgentIdentityErrorReason,
		message: string,
	) {
		super(message);
		this.name = "ExternalAgentIdentityError";
	}
}
