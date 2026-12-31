import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { osApi } from "@/lib/api";
import type {
	HomeChildRunTree,
	HomeChildRunTreeNode,
} from "@tedix/api-contract/schemas/kernel-child-runs";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { Link } from "@/components/kumo/link";
import { WorkCreditStop } from "@/components/work-credit-stop";
import { readCreditStop } from "@tedix/api-contract/schemas/runtime-entitlements";

const STATUS_LABEL: Record<HomeChildRunTreeNode["status"], string> = {
	queued: "Queued",
	running: "Running",
	streaming: "Running",
	requires_approval: "Needs approval",
	partial: "Partly done",
	completed: "Done",
	failed: "Failed",
	canceled: "Stopped",
	unknown: "Status unavailable",
};

const STATUS_VARIANT: Record<HomeChildRunTreeNode["status"], BadgeVariant> = {
	queued: "info",
	running: "info",
	streaming: "info",
	requires_approval: "warning",
	partial: "warning",
	completed: "success",
	failed: "error",
	canceled: "secondary",
	unknown: "secondary",
};

function StopDelegation({
	tediId,
	runId,
	name,
}: {
	tediId: string;
	runId: string;
	name: string;
}) {
	const [open, setOpen] = useState(false);
	const stop = useMutation({
		mutationFn: () =>
			osApi.cognitiveRuntime.stopRun({
				tediId,
				runId,
				reason: "Stopped from delegated runs in Home chat",
			}),
		onSuccess: () => setOpen(false),
	});
	return (
		<>
			<Button
				size="sm"
				variant="secondary"
				disabled={stop.isPending || stop.isSuccess}
				onClick={() => setOpen(true)}
			>
				{stop.isSuccess ? "Stop requested" : "Stop task"}
			</Button>
			<ConfirmDialog
				title={`Stop this task for ${name}?`}
				description="The main chat and other delegated tasks will continue. Actions already taken cannot be undone."
				confirmLabel="Stop task"
				pendingLabel="Stopping…"
				open={open}
				onOpenChange={(next) => {
					if (!stop.isPending) setOpen(next);
				}}
				onConfirm={() => stop.mutate()}
				isPending={stop.isPending}
				error={stop.error?.message ?? null}
			/>
		</>
	);
}

/** The delegated runs to list: every branch handed to a tedi, in tree order. */
function delegatedChildRuns(
	tree: HomeChildRunTree | undefined,
): HomeChildRunTreeNode[] {
	const walk = (nodes: HomeChildRunTreeNode[]): HomeChildRunTreeNode[] =>
		nodes.flatMap((node) => [
			...(node.delegatedTediId || node.childRunId ? [node] : []),
			...walk(node.children),
		]);
	return walk(tree?.nodes ?? []);
}

/** True while any listed run can still change, so the panel keeps polling. */
export function childRunsActive(tree: HomeChildRunTree | undefined): boolean {
	return delegatedChildRuns(tree).some((node) => node.active);
}

/**
 * The delegated runs of a Home chat: which tedi has each, its state, and a
 * Retry for a failed delegation that may be tried again. At the retry limit
 * the button is replaced by the reason.
 */
export function HomeChildRunsPanel({
	tree,
	tediNames,
	retryingWorkItemId,
	onRetry,
}: {
	tree: HomeChildRunTree | undefined;
	tediNames: Record<string, string>;
	retryingWorkItemId?: string | null;
	onRetry: (workItemId: string) => void;
}) {
	const nodes = delegatedChildRuns(tree);
	if (nodes.length === 0) return null;
	return (
		<Surface
			role="region"
			aria-label="Delegated runs"
			data-testid="home-child-runs-panel"
			className="flex flex-col gap-2 p-3"
		>
			<Text as="span" role="caption" tone="secondary">
				Delegated runs
			</Text>
			<ul className="flex flex-col gap-2">
				{nodes.map((node) => {
					const recovery = node.recovery;
					const preview = node.metadata?.preview;
					const creditStop =
						node.status === "failed" && typeof preview === "string"
							? readCreditStop(preview)
							: null;
					const workItemId = node.metadata?.workItemId;
					const tedi =
						(node.delegatedTediId
							? tediNames[node.delegatedTediId]
							: undefined) ?? node.label;
					const objective =
						typeof node.metadata?.objective === "string"
							? node.metadata.objective
							: null;
					return (
						<li
							key={node.id}
							className="flex flex-wrap items-center gap-2"
							data-status={node.status}
						>
							<Text as="span" weight="semibold">
								{tedi}
							</Text>
							<Badge variant={STATUS_VARIANT[node.status]}>
								{STATUS_LABEL[node.status]}
							</Badge>
							{objective ? (
								<Text as="span" role="caption" tone="secondary">
									{objective}
								</Text>
							) : null}
							{node.active &&
							node.status !== "unknown" &&
							node.childRunId &&
							node.delegatedTediId ? (
								<StopDelegation
									key={node.childRunId}
									tediId={node.delegatedTediId}
									runId={node.childRunId}
									name={tedi}
								/>
							) : null}
							{creditStop ? (
								<>
									<WorkCreditStop
										code={creditStop.code}
										tediId={node.delegatedTediId}
										childRunId={node.childRunId}
									/>
									{typeof workItemId === "string" && (
										<Link href={`/work/items/${workItemId}`}>Open task</Link>
									)}
								</>
							) : recovery?.canRetry ? (
								<Button
									size="sm"
									variant="secondary"
									disabled={retryingWorkItemId === recovery.workItemId}
									onClick={() => onRetry(recovery.workItemId)}
								>
									{retryingWorkItemId === recovery.workItemId
										? "Retrying…"
										: `Retry (${recovery.retryCount} of ${recovery.retryCeiling} used)`}
								</Button>
							) : recovery?.blockedReason ? (
								<Text as="span" role="caption" tone="secondary">
									{recovery.blockedReason}
								</Text>
							) : null}
						</li>
					);
				})}
			</ul>
		</Surface>
	);
}
