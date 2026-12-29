import { callRpc, serviceBindingFetch } from "@tedix/api-client/internal";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { DbClient } from "@tedix/db/client";
import { getSkillSchedule } from "@tedix/db/queries/skill-schedules/reads";

/** Called in a durable host step after the workflow passes its output checks. */
export async function deliverScheduledReport(
	db: DbClient,
	env: { API_SERVICE?: Fetcher; PLATFORM_SERVICE_TOKEN: string },
	run: {
		runId: string;
		orgId: string;
		tediId: string;
		skillId: string;
		executionEpoch: number;
	},
	output: unknown,
): Promise<string | null> {
	const schedule = await getSkillSchedule(db, run.skillId, run.orgId);
	if (!schedule?.reportDelivery) return null;
	if (
		isRecord(output) &&
		["skipped", "off_slot", "no_work"].includes(String(output.status))
	)
		return null;
	const markdown =
		typeof output === "string"
			? output
			: isRecord(output)
				? (output.report ?? output.summary)
				: undefined;
	if (typeof markdown !== "string" || !markdown.trim())
		throw new Error(
			"Report delivery needs a text result, report or summary from the workflow.",
		);
	if (!env.API_SERVICE)
		throw new Error("Scheduled report delivery is unavailable.");
	const result = await callRpc<{ outputId: string | null }>(
		"skills/saveScheduledReport",
		{
			runId: run.runId,
			executionEpoch: run.executionEpoch,
			markdown: markdown.trim(),
		},
		{
			apiUrl: "https://api",
			fetch: serviceBindingFetch(env.API_SERVICE),
			headers: {
				"X-Service-Binding": "true",
				"X-Tedix-Org-Id": run.orgId,
				"X-Tedix-Tedi-Id": run.tediId,
				"X-Tedix-Tedi-Scopes": "tedis:write",
				Authorization: `Bearer ${env.PLATFORM_SERVICE_TOKEN}`,
			},
		},
	);
	return result.outputId;
}
