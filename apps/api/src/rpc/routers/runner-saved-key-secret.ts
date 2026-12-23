import { baseErrorConstructors } from "@tedix/api-contract/errors";
import {
	KEY_SECRETS_UNAVAILABLE_MESSAGE,
	readKeySecret,
} from "../../services/provider-key-secrets";
import type { BaseContext } from "../context";

/**
 * A saved own-key or gateway secret. A server without the master key fails
 * as unavailable, so its fault is not reported as the organization's key.
 */
export async function savedKeySecret(
	context: BaseContext,
	organizationId: string,
	secretRef: string,
	missingMessage: string,
) {
	const secret = await readKeySecret(
		{
			db: context.db,
			masterKey: context.env.SECRETS_MASTER_KEY,
			organizationId,
		},
		{ secretRef },
	);
	if (secret.kind === "no_master_key")
		throw baseErrorConstructors.SERVICE_UNAVAILABLE({
			message: KEY_SECRETS_UNAVAILABLE_MESSAGE,
		});
	if (secret.kind === "missing")
		throw baseErrorConstructors.NOT_FOUND({ message: missingMessage });
	return secret.value;
}
