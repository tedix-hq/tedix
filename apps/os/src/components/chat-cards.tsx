import { ArrowCounterClockwise, CaretRight, Play } from "@phosphor-icons/react";
import type { TediRunStatus } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import type { ComponentType, ReactNode } from "react";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { OsRouterLink } from "@/components/kumo/link-provider";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { sentenceCase } from "@/lib/format";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { asRecord } from "@tedix/api-contract/utils/is-record";

// UNTRUSTED TEXT. Every string these cards render that an MCP server or a tool
// authored — tool name, app slug, arg/result/error preview, approval summary,
// operator question, delegated-tedi label, activity label — goes through
// `sanitizeUntrustedText` AT THE RENDER SITE. Not at construction: these
// components are exported and a caller can hand them state built anywhere, so
// the render is the only point that cannot be bypassed. `ChatMarkdown` is the
// other half of the same chokepoint for the markdown path.

export function asString(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

// Injectable-link seam shared by every run chip. Tests can pass a stub when
// rendering without a RouterProvider.
export type CardRunLinkProps = {
	to: "/work/runs/$runId" | "/work/executions/$runId";
	params: { runId: string };
	search?: { branch?: string };
	className?: string;
	title?: string;
	"aria-label"?: string;
	children?: ReactNode;
};
const DefaultCardRunLink: ComponentType<CardRunLinkProps> = OsRouterLink;

/** THE run linkage chip — used by chat bubbles and every live card. */
export function RunLinkChip({
	runId,
	label = "Run details",
	LinkComponent = DefaultCardRunLink,
}: {
	runId: string;
	label?: string;
	LinkComponent?: ComponentType<CardRunLinkProps>;
}) {
	return (
		<LinkComponent
			to="/work/runs/$runId"
			params={{ runId }}
			title={`Open run ${runId}`}
			aria-label={`Open ${label.toLowerCase()} for run ${runId}`}
			className="no-underline"
		>
			<Badge variant="outline">
				{label}
				<CaretRight size={11} aria-hidden />
			</Badge>
		</LinkComponent>
	);
}

/** Home/kernel execution linkage; never feed these ids to the skill-run route. */
export function ExecutionLinkChip({
	runId,
	branch,
	label = "View execution",
	appearance = "chip",
	LinkComponent = DefaultCardRunLink,
}: {
	runId: string;
	branch?: string;
	label?: string;
	appearance?: "chip" | "inline";
	LinkComponent?: ComponentType<CardRunLinkProps>;
}) {
	return (
		<LinkComponent
			to="/work/executions/$runId"
			params={{ runId }}
			search={branch ? { branch } : undefined}
			title={`Open Home execution ${runId}`}
			aria-label={`Open ${label.toLowerCase()} for Home run ${runId}`}
			className={
				appearance === "chip"
					? "no-underline"
					: "inline-flex items-center gap-0.5 text-kumo-subtle type-tedix-caption no-underline hover:text-kumo-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus min-h-8 rounded-md px-1 max-sm:min-h-11 coarse:min-h-11"
			}
		>
			{appearance === "chip" ? (
				<Badge variant="outline">
					{label}
					<CaretRight size={11} aria-hidden />
				</Badge>
			) : (
				<>
					{label}
					<CaretRight size={11} aria-hidden />
				</>
			)}
		</LinkComponent>
	);
}

// ---------------------------------------------------------------------------
// Status chips
// ---------------------------------------------------------------------------

export const TERMINAL_RUN_STATUSES: ReadonlySet<TediRunStatus> =
	new Set<TediRunStatus>(["completed", "failed", "canceled"]);

const RUN_STATUS_VARIANTS: Record<TediRunStatus, BadgeVariant> = {
	queued: "info",
	running: "info",
	completed: "success",
	failed: "error",
	canceled: "secondary",
	requires_approval: "warning",
};

export function RunStatusChip({ status }: { status: TediRunStatus }) {
	return (
		<Badge
			variant={RUN_STATUS_VARIANTS[status] ?? "secondary"}
			data-status={status}
		>
			{sentenceCase(status)}
		</Badge>
	);
}

// ---------------------------------------------------------------------------
// <WorkflowOfferCard/>
// ---------------------------------------------------------------------------

/**
 * The workflow Home offered in its latest reply. The offer stands only while
 * that reply is the newest run in the conversation; any later turn retires it.
 */
export function offeredWorkflowFromRuns(
	runs: readonly HomeRun[],
): { runId: string; slug: string } | null {
	const latest = [...runs].sort(
		(a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
	)[0];
	if (!latest || latest.status !== "completed") return null;
	const route = asRecord(asRecord(latest.metadata)?.kernelRoute);
	const slug = asString(route?.workflowHint)?.trim();
	return route?.routeKind === "run_workflow" && slug
		? { runId: latest.id, slug }
		: null;
}

/** Start button for a workflow Home offered; typed replies never start it. */
export function WorkflowOfferCard({
	slug,
	canStart,
	starting = false,
	onStart,
}: {
	slug: string;
	canStart: boolean;
	starting?: boolean;
	onStart: () => void;
}) {
	return (
		<li data-slot="workflow-offer-card" className="flex w-full justify-start">
			<Surface
				tier="panel"
				className="flex w-full min-w-0 max-w-[860px] flex-wrap items-center gap-3 px-3.5 py-2.5"
			>
				<Text as="span" className="min-w-0 flex-1 break-words">
					Start the {sanitizeUntrustedText(slug)} workflow
				</Text>
				{canStart ? (
					<Button
						size="sm"
						icon={<Play size={14} />}
						loading={starting}
						disabled={starting}
						onClick={onStart}
					>
						Start
					</Button>
				) : (
					<Text as="span" role="label" tone="secondary">
						Your account cannot start workflows.
					</Text>
				)}
			</Surface>
		</li>
	);
}

// ---------------------------------------------------------------------------
// <RunControls/>
// ---------------------------------------------------------------------------

/** Statuses `cancelRun` can interrupt — the run set's active set. */
const STOPPABLE_RUN_STATUSES: ReadonlySet<TediRunStatus> =
	new Set<TediRunStatus>(["queued", "running", "requires_approval"]);

/** True while the composer's send slot shows Stop for this run. */
export function isStoppableRunStatus(status: TediRunStatus): boolean {
	return STOPPABLE_RUN_STATUSES.has(status);
}

/**
 * Retry for one failed run; Stop lives in the composer's send slot. Pure and
 * NEVER optimistic: Retry only dispatches; the integrator keeps `status`
 * sourced from the run set / stream terminals (`run.failed`, `run.started` of
 * the retry) and passes `pending` from the mutation. Retry supports failed
 * delegated runs and model failures before routing. The API rechecks
 * eligibility. Renders null when no control applies.
 */
export function RunControls({
	status,
	delegated = false,
	routeRetryable = false,
	pending = false,
	onRetry,
}: {
	status: TediRunStatus;
	/** True when the run has a `delegatedTediId` (retry eligibility). */
	delegated?: boolean;
	/** A model failure before any route or side effect was selected. */
	routeRetryable?: boolean;
	/** True while a cancel/retry mutation is in flight. */
	pending?: boolean;
	onRetry?: () => void;
}) {
	if (status !== "failed" || !(delegated || routeRetryable)) return null;
	return (
		<div
			data-slot="run-controls"
			data-run-status={status}
			data-pending={pending || undefined}
			// Retry opens a new execution epoch that spends, so it may not render
			// its effect before the server confirms: the only in-flight signal is
			// a busy control.
			aria-busy={pending || undefined}
			className="flex items-center gap-2"
		>
			<Button
				size="sm"
				variant="outline"
				icon={<ArrowCounterClockwise size={14} />}
				disabled={pending}
				onClick={() => onRetry?.()}
			>
				Retry
			</Button>
		</div>
	);
}
