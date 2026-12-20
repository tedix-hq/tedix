/** Review a saved policy offline, then append a revision through the owner's CLI. */
import { isDeepStrictEqual } from "node:util";
import {
	getRunnerPolicyResultSchema,
	setRunnerPolicyInputSchema,
} from "@tedix/api-contract/schemas/runner-policy";
import { migrateHostedCredits } from "../src/scheduler-startup-credits";

const raw = await Bun.stdin.json();
const { current } = getRunnerPolicyResultSchema.parse(raw);
if (!current || !current.policy.routing.startupCredits?.["t3/opencode"]) {
	console.error("No shared OpenCode balance to migrate.");
} else {
	const routing = migrateHostedCredits(current.policy.routing);
	const input = {
		expectedRevision: current.revision,
		policy: {
			...raw.current.policy,
			routing: {
				...raw.current.policy.routing,
				startupCredits: routing.startupCredits,
			},
		},
		reason: "Move hosted startup credits to provider-specific routing",
	};
	const parsed = setRunnerPolicyInputSchema.parse(input);
	if (!isDeepStrictEqual(parsed.policy, input.policy))
		throw new Error(
			"Policy validation would change other settings. Review before saving.",
		);
	if (routing.startupCredits?.["t3/opencode/*"]?.balanceUsd)
		console.error(
			"Unassigned credits will remain on hold until the owner confirms the provider.",
		);
	console.log(JSON.stringify(input, null, 2));
}
