import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import type { ProjectHealthJudgmentSchema } from "@tedix/api-contract/contracts/projects";
import type { FactoryHealth } from "@tedix/api-contract/schemas/factories";
import type * as z from "zod";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Label } from "@/components/kumo/label";
import { SectionCollection } from "@/components/kumo/page";
import { CopyableId } from "@/components/kumo/page-shell";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { useWorkPrincipalNames } from "@/components/work-operations-shared";
import {
	WorkListSkeleton,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import { osApi } from "@/lib/api";
import { useOsFormattingPreferences } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { PROJECT_HEALTH_LABELS } from "@/lib/project-health-labels";
import {
	factoryHealthQueryOptions,
	PROJECT_HEALTH_PAGE_SIZE,
	projectHealthJudgmentsQueryOptions,
} from "@/lib/query-options/projects";
import { osQueryKeys } from "@/lib/os-query-options";
import { relativeTime } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

type Judgment = z.output<typeof ProjectHealthJudgmentSchema>;
type Health = Judgment["health"];

const HEALTH_OPTIONS: ReadonlyArray<{
	value: Health;
	variant: "success" | "warning" | "error" | "secondary";
}> = [
	{ value: "on_track", variant: "success" },
	{ value: "at_risk", variant: "warning" },
	{ value: "off_track", variant: "error" },
	{ value: "paused", variant: "secondary" },
];

const HEALTH_BY_VALUE = new Map(
	HEALTH_OPTIONS.map((option) => [option.value, option]),
);

const VERDICT_BADGE: Record<
	FactoryHealth["verdict"],
	{ label: string; variant: "success" | "warning" | "error" | "secondary" }
> = {
	healthy: { label: "Healthy", variant: "success" },
	idle: { label: "Idle", variant: "warning" },
	failing: { label: "Failing", variant: "error" },
	not_firing: { label: "Not firing", variant: "error" },
	paused: { label: "Paused", variant: "secondary" },
	pending: { label: "Pending", variant: "secondary" },
};

function RecordJudgment({ projectId }: { projectId: string }) {
	const client = useQueryClient();
	const [health, setHealth] = useState<Health>("on_track");
	const [summary, setSummary] = useState("");
	const record = useMutation({
		mutationFn: () =>
			osApi.projects.recordHealthJudgment({
				id: projectId,
				health,
				summary: summary.trim(),
			}),
		onSuccess: async () => {
			setSummary("");
			await client.invalidateQueries({ queryKey: osQueryKeys.projects() });
		},
	});
	return (
		<form
			aria-label="Record health judgment"
			className="grid gap-3 border-kumo-hairline border-t py-3"
			onSubmit={(event) => {
				event.preventDefault();
				if (summary.trim() && !record.isPending) record.mutate();
			}}
		>
			<div
				role="group"
				aria-label="Health"
				className="flex min-w-0 flex-wrap gap-2"
			>
				{HEALTH_OPTIONS.map((option) => (
					<Button
						key={option.value}
						type="button"
						size="sm"
						variant={health === option.value ? "default" : "outline"}
						aria-pressed={health === option.value}
						onClick={() => setHealth(option.value)}
					>
						{PROJECT_HEALTH_LABELS[option.value]}
					</Button>
				))}
			</div>
			<div className="grid gap-1.5">
				<Label htmlFor={`health-summary-${projectId}`}>Summary</Label>
				<Textarea
					id={`health-summary-${projectId}`}
					value={summary}
					maxLength={10_000}
					placeholder="Why is the project in this state?"
					onChange={(event) => setSummary(event.target.value)}
				/>
			</div>
			<div className="flex min-w-0 flex-wrap items-center gap-3">
				<Button
					type="submit"
					size="sm"
					disabled={!summary.trim() || record.isPending}
				>
					{record.isPending ? "Recording…" : "Record judgment"}
				</Button>
				{record.isError ? (
					<Text as="p" role="label" tone="error" className="m-0">
						{errorMessage(record.error, "The judgment could not be recorded.")}
					</Text>
				) : null}
			</div>
		</form>
	);
}

/**
 * Recorded health judgments for the project, newest first, with a form for
 * owners and admins to add one. Judgments belong to the project, not to any
 * single factory.
 */
export function ProjectHealth({
	projectId,
	organizationId,
}: {
	projectId: string;
	organizationId?: string;
}) {
	useOsFormattingPreferences();
	const role = useOsOperationalContext().data?.authority.role;
	const canRecord = role === "owner" || role === "admin";
	const judgments = useInfiniteQuery(
		projectHealthJudgmentsQueryOptions(projectId),
	);
	const names = useWorkPrincipalNames(organizationId);
	if (judgments.isError && !judgments.data)
		return (
			<WorkReadFailure
				title="Health judgments unavailable"
				fallback="This project's health judgments could not be loaded. Try again."
				error={judgments.error}
				onRetry={() => judgments.refetch({ cancelRefetch: false })}
				retrying={judgments.isFetching}
			/>
		);
	const rows =
		judgments.data?.pages.flatMap((page) =>
			page.slice(0, PROJECT_HEALTH_PAGE_SIZE),
		) ?? [];
	return (
		<SectionCollection
			title="Project health"
			description="What people and agents have judged about how this project is going."
			empty="No health judgments recorded yet."
			footer={
				<>
					{judgments.hasNextPage ? (
						<div className="flex flex-wrap items-center gap-3 py-3">
							<Button
								type="button"
								size="sm"
								variant="outline"
								disabled={judgments.isFetching}
								onClick={() =>
									void judgments.fetchNextPage({ cancelRefetch: false })
								}
							>
								{judgments.isFetchingNextPage
									? "Loading older judgments…"
									: "Show older judgments"}
							</Button>
							{judgments.isFetchNextPageError ? (
								<Text as="p" role="label" tone="error" className="m-0">
									Older judgments could not be loaded. Try again.
								</Text>
							) : null}
						</div>
					) : null}
					{canRecord ? <RecordJudgment projectId={projectId} /> : null}
				</>
			}
		>
			{judgments.isPending ? (
				<li>
					<WorkListSkeleton rows={2} label="Loading health judgments" />
				</li>
			) : rows.length ? (
				rows.map((row) => {
					const option = HEALTH_BY_VALUE.get(row.health);
					return (
						<li
							key={row.id}
							data-health-judgment={row.health}
							className="grid min-w-0 gap-1"
						>
							<div className="flex min-w-0 flex-wrap items-center gap-2">
								<Badge variant={option?.variant ?? "secondary"}>
									{PROJECT_HEALTH_LABELS[row.health] ?? row.health}
								</Badge>
								<Text role="label" tone="secondary">
									{names.get(`${row.judgedByType}:${row.judgedById}`) || (
										<>
											Author{" "}
											<CopyableId value={row.judgedById} label="author ID" />
										</>
									)}{" "}
									· {relativeTime(row.observedAt)}
								</Text>
							</div>
							<Text as="p" role="body" className="m-0 whitespace-pre-wrap">
								{row.summary}
							</Text>
						</li>
					);
				})
			) : null}
		</SectionCollection>
	);
}

/** Each of the project's factories with its health verdict and reason; read-only. */
export function ProjectFactoryHealth({ projectId }: { projectId: string }) {
	const health = useQuery(factoryHealthQueryOptions());
	const factories = (health.data?.data ?? []).filter(
		(factory) => factory.projectId === projectId,
	);
	if (health.isError)
		return (
			<WorkReadFailure
				title="Factory health unavailable"
				fallback="This project's factory health could not be loaded. Try again."
				error={health.error}
				onRetry={() => health.refetch({ cancelRefetch: false })}
				retrying={health.isFetching}
			/>
		);
	if (!factories.length) return null;
	return (
		<SectionCollection
			title="Factories"
			description="How each factory in this project is doing."
			empty=""
		>
			{factories.map((factory) => {
				const verdict = VERDICT_BADGE[factory.verdict];
				return (
					<li
						key={factory.skillId}
						className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1"
					>
						<Text role="body" tone="strong">
							{factory.name}
						</Text>
						<Badge variant={verdict.variant}>{verdict.label}</Badge>
						<Text role="label" tone="secondary" className="min-w-0">
							{factory.reason}
						</Text>
					</li>
				);
			})}
		</SectionCollection>
	);
}
