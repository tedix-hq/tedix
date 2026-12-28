import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import {
	innerFailureMessage,
	resolveCodeResult,
	truncationErrorMessage,
} from "./code-result";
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

/**
 * Both reads run in the gateway and send back only what the report shows: a
 * settled run keeps its ids, long answers become a preview. Whole answers made
 * this command download 100 KB in small pages and take 8 seconds.
 */
const CLIP = `const clip = (v) => typeof v === "string" ? v.slice(0, 140) : Array.isArray(v) ? v.map(clip) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clip(x)])) : v;`;

function runsSource(conversationId: string, limit: number): string {
	return `async () => {
  ${CLIP}
  const set = await home.read_home_run_set(${codeModeLiteral({ conversationId, limit, view: "compact" })});
  const runs = set.runSet.runs;
  return { runs: runs.map((r) => ["completed", "failed", "canceled"].includes(r.status)
    ? clip({ id: r.id, status: r.status, delegatedTediId: r.delegatedTediId, childRunId: r.childRunId, metadata: { childRunPreview: r.metadata?.childRunPreview } })
    : clip(r)) };
}`;
}

export function delegationsSource(conversationId: string): string {
	return `async () => {
  ${CLIP}
  const listPage = (offset) => tedis.list_tedis({ limit: 100, offset }).catch(() => null);
  const [result, first] = await Promise.all([
    home.read_child_run_tree(${codeModeLiteral({ conversationId, view: "compact" })}),
    listPage(0),
  ]);
  const wanted = new Set();
  const want = (n) => {
    if (n.delegatedTediId) wanted.add(n.delegatedTediId);
    (n.children ?? []).forEach(want);
  };
  result.tree.nodes.forEach(want);
  const names = {};
  let page = first;
  for (let offset = 100; page; offset += 100) {
    for (const t of page.data) {
      names[t.id] = t.slug;
      wanted.delete(t.id);
    }
    page = wanted.size && page.pagination?.hasMore ? await listPage(offset) : null;
  }
  const node = (n) => clip({
    homeRunId: n.homeRunId, childRunId: n.childRunId, status: n.status,
    label: names[n.delegatedTediId] ?? n.label,
    metadata: { preview: n.metadata?.preview ?? n.metadata?.progress?.detail ?? n.metadata?.progress?.label },
    children: (n.children ?? []).map(node),
  });
  return { tree: { nodes: result.tree.nodes.map(node) } };
}`;
}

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
		const runCode = (source: string) => client.runCode(source);
		const read = async (source: string) => {
			const result = await resolveCodeResult(runCode, await runCode(source));
			if (result.failures)
				throw new Error(innerFailureMessage(result.failures));
			if (result.truncated) throw new Error(truncationErrorMessage(result));
			return result.value;
		};
		const [runSet, childTree, queue] = await Promise.allSettled([
			read(runsSource(options.conversationId, options.limit ?? 20)),
			read(delegationsSource(options.conversationId)),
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
