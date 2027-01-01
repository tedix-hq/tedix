import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import type { BaseContext } from "../../orpc";
import { errorMessage } from "./runtime-shared";

/**
 * Hands a saved commit to the cloud publisher while its tedi Attempt stays
 * live, so no runner takes the Work meanwhile. False leaves the runner
 * hand-over as the path: the switch is off, or the publisher did not start.
 */
export async function startCloudPublish(
	context: Pick<BaseContext, "db" | "env">,
	input: {
		organizationId: string;
		tediId: string;
		workItemId: string;
		attemptId: string;
	},
): Promise<boolean> {
	try {
		const organization = await getOrganizationById(
			context.db,
			input.organizationId,
		);
		const controls = (
			organization?.metadata as {
				githubWorkstationCredentials?: { cloudPublish?: boolean };
			} | null
		)?.githubWorkstationCredentials;
		if (controls?.cloudPublish !== true || !context.env.TEDI_SERVICE)
			return false;
		const response = await context.env.TEDI_SERVICE.fetch(
			"https://tedi/internal/cloud-publish/start",
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Service-Binding": "true",
				},
				body: JSON.stringify(input),
			},
		);
		const body = (await response.json()) as { started?: boolean };
		return response.ok && body.started === true;
	} catch (error) {
		console.warn("[kernelRuntime] cloud publisher did not start", {
			workItemId: input.workItemId,
			error: errorMessage(error),
		});
		return false;
	}
}
