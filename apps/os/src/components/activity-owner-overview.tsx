import { SegmentedControl } from "./kumo/segmented-control";
import { lazy, Suspense, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import type { DeckCard } from "@tedix/api-contract/schemas/attention";
import { ActivityAreaUpdateSchema } from "@tedix/api-contract/schemas/os-activity-feed";
import { isCriticalDeckCard } from "@tedix/api-contract/utils/deck-curator";
import { OS_COPY } from "@/shared/os-copy";
import {
	plainFeedText,
	plainReceipt,
} from "@tedix/api-contract/utils/activity-feed-text";
import { formatCount } from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";
import { PROJECT_HEALTH_LABELS } from "@/lib/project-health-labels";
import { workAttentionQueryOptions } from "@/lib/query-options/work-operations";
import { workRefreshOptions } from "@/lib/work-refresh";
import { useCardSchedule } from "@/lib/use-card-schedule";
import { absoluteTime } from "@/lib/time";
import { attentionTimestamp } from "@/lib/attention";
import { useRunningWork } from "@/lib/running-work";
import { lastStepSentence } from "@/lib/running-work-step";
import { DecidedForYou } from "./decided-for-you";
import { WorkReadFailure } from "./work-surface-primitives";
import { Badge } from "./kumo/badge";
import { Button } from "./kumo/button";
import {
	LayerCard,
	LayerCardPrimary,
	LayerCardSecondary,
} from "./kumo/layer-card";
import { Progress } from "./kumo/progress";
import { Text } from "./kumo/text";
import { Link } from "./kumo/link";
import { ListSkeleton } from "./list-skeleton";
import { WhenSeen } from "./when-seen";

const WorkInteractionDecisionCard = lazy(() =>
	import("./work-interaction-decision-card").then((m) => ({
		default: m.WorkInteractionDecisionCard,
	})),
);
const WorkApprovalDecisionCard = lazy(() =>
	import("./work-approval-decision-card").then((m) => ({
		default: m.WorkApprovalDecisionCard,
	})),
);
const ApprovalDecisionCard = lazy(() =>
	import("./work-decision-stack").then((m) => ({
		default: m.ApprovalDecisionCard,
	})),
);

const healthVariants = {
	on_track: "success",
	at_risk: "warning",
	off_track: "error",
	paused: "secondary",
} as const;

function ownerQuestion(card: DeckCard) {
	return (
		!card.handled &&
		!card.expired &&
		(isCriticalDeckCard(card) ||
			card.decision?.reversibility === "one_way" ||
			card.decision?.reversibility === "unknown" ||
			card.decision?.tasteOrStrategy === true)
	);
}

function Section({ title, children }: { title: string; children: ReactNode }) {
	return (
		<section
			aria-label={title}
			className="grid min-w-0 gap-3 border-b border-kumo-hairline py-4"
		>
			<Text as="h2" role="section">
				{title}
			</Text>
			{children}
		</section>
	);
}

function PendingRows({ label }: { label: string }) {
	return (
		<div role="status">
			<span className="sr-only">{label}</span>
			<ListSkeleton rows={2} rowClassName="h-10" />
		</div>
	);
}

/** Uses canonical projections; a session ending is never evidence of a deployment. */
const sections = [
	"By area",
	"Running by area",
	"Live and held",
	"Needs you",
] as const;

export function ActivityOwnerOverview({
	projectIds,
}: {
	projectIds?: string[];
}) {
	const [shown, setShown] = useState(3);
	const [answering, setAnswering] = useState<string>();
	const { now } = useCardSchedule();
	const portfolio = useQuery({
		...osQuery.projects.getPortfolio.queryOptions({ input: {} }),
		...workRefreshOptions,
	});
	const attention = useQuery({
		...workAttentionQueryOptions(undefined, "activity"),
		...workRefreshOptions,
	});
	const [section, setSection] = useState<(typeof sections)[number]>("By area");
	const deck = useQuery({
		...osQuery.attention.listDeckCards.queryOptions({
			input: { limit: 100, presentation: "stored" },
		}),
		enabled: section === "Needs you",
		...workRefreshOptions,
	});
	const questions = (deck.data?.cards ?? []).filter(ownerQuestion);
	const projects = (portfolio.data?.data ?? []).filter(
		({ project }) =>
			project.status !== "archived" &&
			(!projectIds || projectIds.includes(project.id)),
	);
	const cards = attention.data?.cards ?? [];
	const areas = projects.map((row) => ({
		...row,
		cards: cards.filter((card) => card.projectId === row.project.id),
		report: ActivityAreaUpdateSchema.safeParse(
			row.project.metadata?.activityOverview,
		).data,
	}));
	const releases = areas.flatMap((area) =>
		(area.report?.releases ?? []).map((release) => ({
			...release,
			area: area.project.name,
		})),
	);
	const today = new Date(
		now.getFullYear(),
		now.getMonth(),
		now.getDate(),
	).getTime();
	const running = useRunningWork(projectIds);
	const groups = [
		...new Set(running.rows.map((row) => row.workItem.projectId)),
	];

	return (
		<div className="min-w-0 break-words" aria-label="Owner overview">
			<SegmentedControl
				ariaLabel="Overview section"
				value={section}
				onValueChange={setSection}
				options={sections.map((value) => ({
					value,
					label: value === "Running by area" ? "Running" : value,
				}))}
			/>
			{section === "Needs you" && (
				<Section title="Needs you">
					<p className="text-kumo-subtle">
						Hard to undo, money, outside people, publication, or a choice of
						direction.
					</p>
					{deck.isError && (
						<WorkReadFailure
							title="Owner questions unavailable"
							error={deck.error}
							onRetry={() => deck.refetch()}
						/>
					)}
					{deck.isPending ? (
						<PendingRows label="Loading owner questions" />
					) : (
						!deck.isError &&
						!questions.length && (
							<p>No owner questions in the loaded decisions.</p>
						)
					)}
					{!deck.isError &&
						questions.slice(0, shown).map((card) => (
							<div
								key={card.id}
								className="grid min-w-0 gap-2 border-t border-kumo-line pt-3"
							>
								<p className="font-semibold">
									{card.presentation?.title ?? card.label}
								</p>
								<p>
									{card.presentation?.recommendation ??
										card.decision?.recommendation ??
										"No recommendation recorded."}
								</p>
								<Button
									variant="outline"
									size="sm"
									className="justify-self-start"
									aria-expanded={answering === card.id}
									onClick={() =>
										setAnswering(answering === card.id ? undefined : card.id)
									}
								>
									{answering === card.id ? "Close answer" : "Answer"}
								</Button>
								<Suspense fallback={<PendingRows label="Loading answer" />}>
									{answering !== card.id ? null : !deck.data?.complete ? (
										<Link href="/work?tab=needs-you&type=decisions">
											{card.label}
										</Link>
									) : card.interaction ? (
										<WorkInteractionDecisionCard
											requestId={card.interaction.request.id}
											preview={card.interaction}
											onNext={() => void deck.refetch()}
										/>
									) : card.workApproval ? (
										<WorkApprovalDecisionCard
											row={card.workApproval}
											onNext={() => void deck.refetch()}
										/>
									) : card.runtimeApproval ? (
										<ApprovalDecisionCard
											id={card.runtimeApproval.id}
											onNext={() => void deck.refetch()}
										/>
									) : (
										<Link href="/work?tab=needs-you&type=decisions">
											{card.label}
										</Link>
									)}
								</Suspense>
							</div>
						))}
					{questions.length > shown && (
						<Button variant="ghost" onClick={() => setShown(shown + 3)}>
							More owner questions
						</Button>
					)}
					{deck.data && !deck.data.complete && (
						<p role="status">
							Some decision sources could not be read. The list is incomplete.
						</p>
					)}
					<Link href="/work?tab=needs-you&type=decisions">
						All requests and decisions
					</Link>
				</Section>
			)}
			{section === "By area" && (
				<Section title="By area">
					{portfolio.isError && (
						<WorkReadFailure
							title="Areas unavailable"
							error={portfolio.error}
							onRetry={() => portfolio.refetch()}
						/>
					)}
					{attention.isError && (
						<WorkReadFailure
							title="Area activity unavailable"
							error={attention.error}
							onRetry={() => attention.refetch()}
						/>
					)}
					{portfolio.isPending && <PendingRows label="Loading areas" />}
					{!portfolio.isPending && !portfolio.isError && areas.length === 0 && (
						<Text as="p" tone="secondary">
							No active projects to show.
						</Text>
					)}
					<ul className="m-0 grid list-none gap-3 p-0 sm:grid-cols-2">
						{areas.map((area) => {
							const latest = area.cards
								.filter(
									(card) =>
										card.column === "done" &&
										attentionTimestamp(
											card.finishedAt ?? card.heartbeatAt ?? "",
										) >= today,
								)
								.sort(
									(a, b) =>
										attentionTimestamp(b.finishedAt ?? b.heartbeatAt ?? "") -
										attentionTimestamp(a.finishedAt ?? a.heartbeatAt ?? ""),
								)[0];
							const todayReport =
								area.report && Date.parse(area.report.observedAt) >= today
									? area.report
									: undefined;
							const update =
								plainReceipt(
									todayReport?.changed ?? latest?.note,
									OS_COPY.feed,
								) || plainFeedText(latest?.title ?? "");
							const finished = area.byDisposition.completed ?? 0;
							const total = finished + (area.byDisposition.accepted ?? 0);
							return (
								<li key={area.project.id} className="min-w-0">
									<LayerCard className="h-full">
										<LayerCardSecondary className="flex flex-wrap items-center justify-between gap-2">
											<Link
												variant="record"
												href={`/work/projects/${area.project.id}`}
												className="min-w-0 wrap-anywhere"
											>
												{area.project.name}
											</Link>
											{area.health ? (
												<Badge variant={healthVariants[area.health]}>
													{PROJECT_HEALTH_LABELS[area.health]}
												</Badge>
											) : null}
										</LayerCardSecondary>
										<LayerCardPrimary className="grid gap-2">
											{total > 0 ? (
												<div className="min-w-0">
													<Text as="p" role="caption" tone="secondary">
														{formatCount(finished)} of {formatCount(total)}{" "}
														{total === 1 ? "task" : "tasks"} complete
													</Text>
													<Progress
														aria-label={`Task completion for ${area.project.name}`}
														value={finished}
														max={total}
													/>
												</div>
											) : (
												<Text as="p" role="caption" tone="secondary">
													No accepted or completed tasks
												</Text>
											)}
											{update && (
												<Text as="p" className="wrap-anywhere">
													{update}
												</Text>
											)}
											{todayReport?.next ? (
												<Text as="p" role="caption" className="wrap-anywhere">
													Next · {plainFeedText(todayReport.next)}
												</Text>
											) : area.next ? (
												<Text as="p" role="caption" className="wrap-anywhere">
													Next ·{" "}
													<Link href={`/work/items/${area.next.id}`}>
														{plainFeedText(area.next.title)}
													</Link>
												</Text>
											) : null}
										</LayerCardPrimary>
									</LayerCard>
								</li>
							);
						})}
					</ul>
				</Section>
			)}
			{section === "Running by area" && (
				<Section title="Running by area">
					{running.error ? (
						<WorkReadFailure
							title="Running work unavailable"
							error={running.error}
							onRetry={running.refetch}
							retrying={running.fetching}
						/>
					) : running.pending ? (
						<PendingRows label="Loading running work" />
					) : (
						!running.rows.length && <p>Nothing is running now.</p>
					)}
					{groups.map((id) => (
						<div key={id ?? "unfiled"} className="grid min-w-0 gap-2">
							<h3 className="font-semibold">
								{portfolio.data?.data.find((row) => row.project.id === id)
									?.project.name ??
									attention.data?.projects.find((project) => project.id === id)
										?.name ??
									"No area assigned"}
							</h3>
							<ul className="grid gap-2">
								{running.rows
									.filter(({ workItem }) => workItem.projectId === id)
									.map(({ workItem, lastStep }) => (
										<li key={workItem.id}>
											<Link href={`/work/items/${workItem.id}`}>
												{plainFeedText(workItem.title) || workItem.title}
											</Link>
											{" · "}
											{lastStepSentence(lastStep)}
										</li>
									))}
							</ul>
						</div>
					))}
				</Section>
			)}
			{section === "Live and held" && (
				<Section title="Live and held">
					<p className="text-kumo-subtle">
						Dated reports from each area’s lead. A finished task alone does not
						prove it is live.
					</p>
					{portfolio.isError ? (
						<WorkReadFailure
							title="Release reports unavailable"
							error={portfolio.error}
							onRetry={() => portfolio.refetch()}
						/>
					) : portfolio.isPending ? (
						<PendingRows label="Loading release reports" />
					) : (
						!releases.length && (
							<p>
								No live or held release report recorded. Deployment state is
								unknown.
							</p>
						)
					)}
					<ul className="grid gap-2">
						{releases.map((release, index) => (
							<li key={`${release.area}:${index}`}>
								<strong>{release.state === "live" ? "Live" : "Held"}</strong>
								{" · "}
								{release.area}
								{" · "}
								<Link href={release.href}>{release.label}</Link>
								{" · "}
								{release.detail}
								{" · "}
								<time dateTime={release.at}>{absoluteTime(release.at)}</time>
							</li>
						))}
					</ul>
				</Section>
			)}
			<div className="pt-4">
				<WhenSeen className="h-24">
					<DecidedForYou />
				</WhenSeen>
			</div>
		</div>
	);
}
