import type {
	VerifyHumanMcpGrantInput,
	VerifySignedHumanMcpGrantInput,
} from "@tedix/api-contract/schemas/mcp-grant";
import type { DbClient } from "@tedix/db/client";
import {
	startGrantVerificationTiming,
	verifyHumanMcpGrantStages,
} from "./grant-verify-stages";
import {
	deny,
	inheritExistingGrant,
	judgeLedger,
} from "./human-mcp-grant-ledger";
import type { HumanMcpGrantDecision } from "./mcp-grant";

export { releaseTokenConsent } from "./human-mcp-grant-ledger";

// Keep I/O request-local: a pending promise can outlive a disconnected caller.
export async function verifyHumanMcpGrant(
	db: DbClient,
	env: CloudflareEnv,
	input: VerifyHumanMcpGrantInput,
	options: {
		defer?: (promise: Promise<unknown>) => void;
		/** Paid inference needs fresh membership, client and consent on every call. */
		liveResourceUrl?: string;
	} = {},
): Promise<HumanMcpGrantDecision> {
	const { mark, route, logTiming } = startGrantVerificationTiming();
	let decision: HumanMcpGrantDecision | undefined;
	const inherited = "inheritExistingGrant" in input;
	let signed: VerifySignedHumanMcpGrantInput | undefined;
	try {
		if (inherited) {
			const found = await inheritExistingGrant(db, env, input);
			mark("inherit");
			if ("denied" in found) {
				decision = deny(found.denied);
				return decision;
			}
			signed = found.input;
		} else {
			signed = input;
		}
		decision = await verifyHumanMcpGrantStages(
			db,
			env,
			signed,
			mark,
			options.defer,

			route,
			{ deny, judgeLedger },
			options.liveResourceUrl,
		);
		// A last-known snapshot cannot establish a fresh refusal.

		if (
			route.lastKnown &&
			!decision.allowed &&
			decision.reason !== "grant_store_busy" &&
			decision.reason !== "provider_timeout"
		)
			decision = deny("provider_unavailable");
		if (inherited && decision.allowed)
			decision = { ...decision, consentRevision: signed.consentRevision };
		return decision;
	} finally {
		logTiming(
			inherited,
			signed?.selectedTenantIds.length ?? 0,
			input.targetOrganization !== undefined,
			decision,
		);
	}
}
