import { runStatusWatch } from "./status-watch";
import { errorText } from "./format-trace-inspect";
import { fileNativeBootstrapCache } from "./native-bootstrap-cache";
import type { TedixHomeClient } from "./home-client";
import { type CliOptions } from "./shared";
import { buildStatusReport, renderStatusReport } from "./status";
import { callConfiguredNativeTool } from "./work-native";
import { ListWorkCliProjectionResultSchema } from "@tedix/api-contract/schemas/work-cli-projections";
import {
	readAvailableDutyStatuses,
	type SupervisorDutyStatus,
} from "./supervise-duty-status";

export async function runStatusCommand(
	client: TedixHomeClient,
	options: CliOptions,
	workspaceName: string,
	targetWorkspace: string,
	authSource: string,
	signal: AbortSignal,
) {
	const readStatus = async (): Promise<{
		text: string;
		failed: boolean;
	}> => {
		let duties: SupervisorDutyStatus[] = [];
		let dutyError: string | undefined;
		try {
			duties = readAvailableDutyStatuses(process.env);
		} catch (error) {
			dutyError = `Local runners: ${errorText(error)}`;
		}
		// Compact operator dashboard for the current conversation: in-flight
		// runs, pending approvals, recent delegations — one read instead of
		// stitching runs/messages/child-tree by hand.
		const [runSet, childTree, queue] = await Promise.allSettled([
			client.readHomeRunSet({
				conversationId: options.conversationId,
				limit: options.limit ?? 20,
			}),
			client.readChildRunTree({
				conversationId: options.conversationId,
			}),
			callConfiguredNativeTool(
				{
					client: client,
					workspace: targetWorkspace,
					mcpUrl: options.url,
					bootstrapCache: fileNativeBootstrapCache(),
					nativeCacheScope: JSON.stringify([targetWorkspace, authSource]),
					signal,
				},
				"work.list_work_item_cli_rows",
				{ view: "board", disposition: "accepted", limit: 10 },
			).then((value) => ListWorkCliProjectionResultSchema.parse(value)),
		]);
		const report = buildStatusReport({
			conversationId: options.conversationId,
			duties,
			workspace: workspaceName,
			organization: options.organization,
			runSet: runSet.status === "fulfilled" ? runSet.value : null,
			childTree: childTree.status === "fulfilled" ? childTree.value : undefined,
			errors: [
				dutyError ?? null,
				runSet.status === "rejected"
					? `Runs: ${errorText(runSet.reason)}`
					: null,
				childTree.status === "rejected"
					? `Delegations: ${errorText(childTree.reason)}`
					: null,
			].filter((v): v is string => v !== null),
		});
		if (queue.status === "fulfilled")
			report.workQueue = queue.value.data.map(({ id, title, priority }) => ({
				id,
				title,
				priority,
			}));
		else
			report.errors = [
				...(report.errors ?? []),
				`Work queue: ${errorText(queue.reason)}`,
			];
		const failed = Boolean(report.errors?.length);
		if (failed && options.watchIntervalMs === undefined) process.exitCode = 2;
		return {
			text: renderStatusReport(report, { json: options.json }),
			failed,
		};
	};
	if (options.watchIntervalMs === undefined) {
		console.log((await readStatus()).text);
		return;
	}
	await runStatusWatch({
		read: readStatus,
		write: (text) => process.stdout.write(text),
		sleep: (ms, signal) =>
			new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, ms);
				signal.addEventListener(
					"abort",
					() => {
						clearTimeout(timer);
						resolve();
					},
					{ once: true },
				);
			}),
		signal,
		intervalMs: options.watchIntervalMs,
		tty: Boolean(process.stdout.isTTY) && !options.json,
	});
}
