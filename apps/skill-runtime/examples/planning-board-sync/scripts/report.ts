import { checked } from "./board-reads";

export async function writeReport({
	config,
	os,
	runId,
	slot,
	snapshot,
	projectPageIds,
	journal,
}) {
	await journal.checkpoint("report", async () => {
		const { state, report } = journal;
		for (const [key, value] of Object.entries(state)) {
			if (key.startsWith("effect:") && value.phase === "intent")
				report.gaps.push(
					`Uncertain write ${key.slice(7)}; inspect the target and reconcile its receipt before retrying.`,
				);
		}
		const current = checked(
			await os.get_os_output({ outputId: config.reportOutputId }),
		);
		const body = `# Notion ↔ OS sync — first pass\n\nRun ${runId} · ${slot.at}\n\n${projectPageIds ? "Targeted project retry." : "Full board pass."}\n\n${report.linked.filter((r) => r.kind === "project").length}/${snapshot.remote.length} projects linked; ${report.linked.filter((r) => r.kind === "task").length}/${snapshot.tasks.length} tasks linked; ${snapshot.meetings.length} meeting rows read; ${report.created.length} created; ${report.changed.length} Notion pages enriched.\n\n## Projects\n${report.linked
			.filter((r) => r.kind === "project")
			.map(
				(r) =>
					`- ${r.name}: [Notion](${r.page}) ↔ [Work](${config.osBaseUrl}/work/projects/${r.id})${report.changed.includes(r.page) ? " · enriched" : ""}`,
			)
			.join(
				"\n",
			)}\n\n## Created\n${report.created.map((r) => `- ${r.name || r.kind}: ${r.id} ${r.page || ""}`).join("\n") || "None."}\n\n## Rejected optional proposals\n${report.rejectedActions.map((r) => `- ${r.page}: ${r.count} unsupported optional proposal(s); no Work created.`).join("\n") || "None."}\n\n## Needs a decision\n${report.decisions.map((d) => `- ${JSON.stringify(d)}`).join("\n") || "None."}\n\n## Possible merges (not performed)\n${(config.mergeCandidates || []).map((note) => `- ${note}`).join("\n") || "None identified."}\n\n## Signal coverage\n${report.gaps.join("\n") || "Configured sources read successfully."}\n\nNo Notion pages deleted or archived. Planning status never settles an OS execution Attempt. [Write receipts and field baselines](${config.osBaseUrl}/outputs/${config.stateOutputId}); native run ${runId}.\n\n## Exact changed pages\n${report.changed.map((p) => `- ${p}`).join("\n") || "None."}`;
		await os.revise_os_output({
			outputId: config.reportOutputId,
			expectedRevision: current.currentRevision.revision,
			content: body,
			note: `Planning sync ${runId}`,
		});
		const read = checked(
			await os.get_os_output({ outputId: config.reportOutputId }),
		);
		if (!JSON.stringify(read.currentRevision.content).includes(runId))
			throw new Error("Report readback failed");
		return {
			outputId: config.reportOutputId,
			revision: read.currentRevision.revision,
		};
	});
}
