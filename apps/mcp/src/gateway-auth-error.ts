import { isRecord } from "@tedix/api-contract/utils/is-record";
import { buildWwwAuthenticate } from "@tedix/mcp-shared/auth";
import { missingPermissionPlainText } from "./mcp/scope-challenge";

const signIn = "Sign in to this MCP server from your client and retry.";
const reconnect =
	"Reconnect this MCP server in your client and retry with the new token.";
const organization =
	"Select the correct organization in Tedix OS, then reconnect this MCP server.";
const requestAccess =
	"Ask the organization admin to grant access to this MCP server or tool.";
const hints = new Map([
	["authentication_required", signIn],
	["invalid_token", reconnect],
	[
		"invalid_request",
		"Send the access token as Authorization: Bearer <token>.",
	],
	[
		"invalid_service_binding_token",
		"Configure the calling service with the current platform service token.",
	],
	[
		"invalid_external_agent_token",
		"Exchange a token from your active external-agent session for this MCP server.",
	],
	[
		"external_agent_inactive",
		"Start or resume an authorized external-agent session and exchange a new token.",
	],
	[
		"invalid_delegated_mcp_token",
		"Request a fresh delegation for this MCP server from the authorizing run.",
	],
	[
		"delegated_tenant_mismatch",
		"Request a delegation for this organization's MCP server from the authorizing run.",
	],
	[
		"delegated_work_tool_denied",
		"Use an admitted Work executor with its own Work credential to call this tool.",
	],
	["tenant_mismatch", organization],
	["human_mcp_tenant_mismatch", organization],
	[
		"multi_org_grant_required",
		"Reconnect to Tedix Connect and select the organizations you need on the consent screen.",
	],
	[
		"organization_target_ambiguous",
		"Specify the organization once, in the tool arguments or the X-Tedix-Organization header.",
	],
	[
		"organization_target_invalid",
		"Choose an organization included in your Tedix Connect grant.",
	],
	[
		"direct_tedi_jwt_not_allowed",
		"Resolve the tedi's assigned app credential through its identity provider.",
	],
	[
		"tedi_inactive",
		"Ask the organization admin to activate the tedi assigned to this server.",
	],
	[
		"tedi_validation_denied",
		"Ask the organization admin to check the tedi's access to this server.",
	],
	[
		"forbidden_origin",
		"Use the MCP server's origin or ask the server admin to allow your client's origin.",
	],
	[
		"scope_mapping_missing",
		"Ask the server admin to declare the scope required by this tool.",
	],
	[
		"membership_missing",
		"Ask the organization admin to restore your membership, then reconnect.",
	],
	[
		"client_not_registered",
		"Ask the organization admin to register this MCP client.",
	],
	[
		"client_not_allowed",
		"Ask the organization admin to allow this MCP client.",
	],
	["selection_mismatch", organization],
	[
		"identity_proof_unavailable",
		"Review the provider connection, then obtain a new identity proof.",
	],
	[
		"scope_missing",
		"Ask the organization admin to check the MCP scopes available to this grant, then reconnect.",
	],
]);

type AuthErrorFields = {
	error: string;
	message?: string;
	required_scopes?: readonly string[];
	missing_scopes?: readonly string[];
	hint?: string;
	reason?: string;
};

export function gatewayAuthError(fields: AuthErrorFields, status: 401 | 403) {
	const { error } = fields;
	const required = fields.required_scopes ?? [];
	const missing = fields.missing_scopes ?? [];
	let message =
		status === 401
			? "The gateway requires a valid credential."
			: "The gateway denied access.";
	let hint = status === 401 ? signIn : requestAccess;
	if (error === "insufficient_scope") {
		message = missing.length
			? `Access requires additional permissions. Missing scopes: ${missing.join(", ")}.`
			: "Access requires additional permissions.";
		if (missing.includes("configured-endpoint"))
			hint =
				"Ask the organization admin to add this MCP endpoint to the tedi's allowed endpoints.";
		else if (missing.includes("grant-tool-profile"))
			hint =
				"Ask the organization admin to allow this tool in your MCP grant profile.";
		else hint = missingPermissionPlainText(missing) || requestAccess;
	}
	return {
		error,
		message: fields.message ?? message,
		required_scopes: required,
		missing_scopes: missing,
		hint:
			fields.hint ?? hints.get(fields.reason ?? "") ?? hints.get(error) ?? hint,
	};
}

function readScopes(value: unknown): string[] | undefined {
	return Array.isArray(value)
		? value.filter((scope): scope is string => typeof scope === "string")
		: undefined;
}

/**
 * Normalize the HTTP body once, including denials returned by gateway routes.
 * Every 401 carries a `WWW-Authenticate` challenge naming the protected-resource
 * metadata, so a client refreshes or re-authorizes instead of treating the
 * failure as final.
 */
export async function formatGatewayAuthResponse(
	response: Response,
	hostname: string,
): Promise<Response> {
	const { status } = response;
	if (status !== 401 && status !== 403) return response;

	const json: unknown = await response.json().catch(() => undefined);
	const body = isRecord(json) ? json : {};
	const fields = gatewayAuthError(
		{
			error:
				typeof body.error === "string"
					? body.error
					: status === 401
						? "authentication_required"
						: "forbidden",
			message: typeof body.message === "string" ? body.message : undefined,
			required_scopes: readScopes(body.required_scopes),
			missing_scopes: readScopes(body.missing_scopes),
			hint: typeof body.hint === "string" ? body.hint : undefined,
			reason: typeof body.reason === "string" ? body.reason : undefined,
		},
		status,
	);
	const headers = new Headers(response.headers);
	headers.set("Content-Type", "application/json");
	headers.delete("Content-Length");
	if (status === 401 && !headers.has("WWW-Authenticate")) {
		headers.set(
			"WWW-Authenticate",
			buildWwwAuthenticate(
				hostname,
				fields.error.endsWith("_token") ? "invalid_token" : undefined,
			),
		);
	}
	return Response.json(
		{ ...body, ...fields },
		{ status, statusText: response.statusText, headers },
	);
}
