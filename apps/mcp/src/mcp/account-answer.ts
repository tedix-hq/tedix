import { buildConnectionSetupUrl } from "@tedix/api-contract/utils/connection-capabilities";
import type { SelectedConnectionCredential } from "@tedix/api-contract/schemas/connection-credentials";
import type { ConnectionCapability } from "@tedix/api-contract/schemas/connections";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { coreDb } from "@tedix/db/core-store/scope";
import { contentFreeMcpException, createMcpLogger } from "../log";
import type { RpcToolResult } from "./handler-types";

const log = createMcpLogger("mcp.connection_account");

/**
 * Remember whether the provider accepted the account a call used. Pass only an
 * answer that says so: a call that worked, or a 401. Never fails the call.
 */
export async function recordAccountAnswer(
	env: CoreStoreEnv,
	credential: SelectedConnectionCredential,
	accepted: boolean,
): Promise<void> {
	try {
		// Loaded with the first such call, so it stays off the Worker startup path.
		const { noteAccountAnswer } =
			await import("@tedix/db/queries/refused-accounts");
		await noteAccountAnswer(coreDb(env), credential, accepted);
	} catch (error) {
		log.warn("Could not record whether an account was accepted", {
			event: "connection.account.answer_not_recorded",
			organizationId: credential.organizationId,
			error: contentFreeMcpException(error),
		});
	}
}

/** What a caller reads after a 401: the step that fixes it and who can do it. */
export function refusedAccountData(
	credential: SelectedConnectionCredential,
	providerResponse: unknown,
) {
	const setupUrl = buildConnectionSetupUrl(credential);
	const who =
		credential.scope === "user"
			? "The provider no longer accepts this personal account. Its owner"
			: "The provider no longer accepts the organization's account. An administrator";
	return {
		error: `${who} can open ${setupUrl} to connect it again or replace its key. Trying the call again will not help until then.`,
		providerStatus: 401,
		capability: {
			id: credential.providerId,
			label: "Connected account",
			state: "needs_reauth",
			requiredScopes: [],
			verified: true,
			setupUrl,
		} satisfies ConnectionCapability,
		providerResponse,
	};
}

/** Record what an HTTP provider's status says about the account it was sent. */
export async function withAccountAnswer(
	env: CoreStoreEnv,
	credential: SelectedConnectionCredential | undefined,
	result: RpcToolResult,
): Promise<RpcToolResult> {
	const accepted = result.status >= 200 && result.status < 300;
	const refused = result.status === 401;
	if (!credential || (!accepted && !refused)) return result;
	await recordAccountAnswer(env, credential, accepted);
	return refused
		? { ...result, data: refusedAccountData(credential, result.data) }
		: result;
}
