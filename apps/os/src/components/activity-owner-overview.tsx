import { SegmentedControl } from "./kumo/segmented-control";
import { lazy, Suspense, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import type { DeckCard } from "@tedix/api-contract/schemas/attention";
import { ActivityAreaUpdateSchema } from "@tedix/api-contract/schemas/os-activity-feed";
import { isCriticalDeckCard } from "@tedix/api-contract/utils/deck-curator";
import { OS_COPY } from "@/shared/os-copy";
import { germanCopy } from "@/shared/os-copy-de";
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
		<div
			className="min-w-0 break-words"
			aria-label={germanCopy("Owner overview", "Aufgabenübersicht")}
		>
			<SegmentedControl
				ariaLabel={germanCopy("Overview section", "Ansicht auswählen")}
				value={section}
				onValueChange={setSection}
				options={sections.map((value) => ({
					value,
					label: {
						"By area": germanCopy(value, "Bereiche"),
						"Running by area": germanCopy("Running", "Läuft"),
						"Live and held": germanCopy(value, "Freigaben"),
						"Needs you": germanCopy(value, "Anfragen"),
					}[value],
				}))}
			/>
			{section === "Needs you" && (
				<Section title={germanCopy("Needs you", "Wartet auf dich")}>
					<p className="text-kumo-subtle">
						{germanCopy(
							"Hard to undo, money, outside people, publication, or a choice of direction.",
							"Hier geht es um Geld, Außenstehende, Veröffentlichungen oder Entscheidungen, die weitreichende Folgen haben.",
						)}
					</p>
					{deck.isError && (
						<WorkReadFailure
							title={germanCopy(
								"Owner questions unavailable",
								"Anfragen sind nicht verfügbar",
							)}
							error={deck.error}
							onRetry={() => deck.refetch()}
						/>
					)}
					{deck.isPending ? (
						<PendingRows
							label={germanCopy(
								"Loading owner questions",
								"Anfragen werden geladen",
							)}
						/>
					) : (
						!deck.isError &&
						!questions.length && (
							<p>
								{germanCopy(
									"No owner questions in the loaded decisions.",
									"Bei den geladenen Entscheidungen ist keine Antwort von dir nötig.",
								)}
							</p>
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
										germanCopy(
											"No recommendation recorded.",
											"Keine Empfehlung vorhanden.",
										)}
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
									{answering === card.id
										? germanCopy("Close answer", "Antwort schließen")
										: germanCopy("Answer", "Antworten")}
								</Button>
								<Suspense
									fallback={
										<PendingRows
											label={germanCopy(
												"Loading answer",
												"Antwort wird geladen",
											)}
										/>
									}
								>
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
							{germanCopy("More owner questions", "Weitere Anfragen")}
						</Button>
					)}
					{deck.data && !deck.data.complete && (
						<p role="status">
							{germanCopy(
								"Some decision sources could not be read. The list is incomplete.",
								"Einige Entscheidungen konnten nicht geladen werden. Die Liste ist unvollständig.",
							)}
						</p>
					)}
					<Link href="/work?tab=needs-you&type=decisions">
						{germanCopy(
							"All requests and decisions",
							"Alle Anfragen und Entscheidungen",
						)}
					</Link>
				</Section>
			)}
			{section === "By area" && (
				<Section title={germanCopy("By area", "Nach Bereich")}>
					{portfolio.isError && (
						<WorkReadFailure
							title={germanCopy(
								"Areas unavailable",
								"Bereiche sind nicht verfügbar",
							)}
							error={portfolio.error}
							onRetry={() => portfolio.refetch()}
						/>
					)}
					{attention.isError && (
						<WorkReadFailure
							title={germanCopy(
								"Area activity unavailable",
								"Aktivitäten der Bereiche sind nicht verfügbar",
							)}
							error={attention.error}
							onRetry={() => attention.refetch()}
						/>
					)}
					{portfolio.isPending && (
						<PendingRows
							label={germanCopy("Loading areas", "Bereiche werden geladen")}
						/>
					)}
					{!portfolio.isPending && !portfolio.isError && areas.length === 0 && (
						<Text as="p" tone="secondary">
							{germanCopy(
								"No active projects to show.",
								"Keine aktiven Projekte.",
							)}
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
														{formatCount(finished)} {germanCopy("of", "von")}{" "}
														{formatCount(total)}{" "}
														{total === 1
															? germanCopy("task complete", "Aufgabe erledigt")
															: germanCopy(
																	"tasks complete",
																	"Aufgaben erledigt",
																)}
													</Text>
													<Progress
														aria-label={germanCopy(
															`Task completion for ${area.project.name}`,
															`Aufgabenfortschritt für ${area.project.name}`,
														)}
														value={finished}
														max={total}
													/>
												</div>
											) : (
												<Text as="p" role="caption" tone="secondary">
													{germanCopy(
														"No accepted or completed tasks",
														"Keine angenommenen oder erledigten Aufgaben",
													)}
												</Text>
											)}
											{update && (
												<Text as="p" className="wrap-anywhere">
													{update}
												</Text>
											)}
											{todayReport?.next ? (
												<Text as="p" role="caption" className="wrap-anywhere">
													{germanCopy("Next", "Als Nächstes")} ·{" "}
													{plainFeedText(todayReport.next)}
												</Text>
											) : area.next ? (
												<Text as="p" role="caption" className="wrap-anywhere">
													{germanCopy("Next", "Als Nächstes")} ·{" "}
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
				<Section
					title={germanCopy(
						"Running by area",
						"Laufende Aufgaben nach Bereich",
					)}
				>
					{running.error ? (
						<WorkReadFailure
							title={germanCopy(
								"Running work unavailable",
								"Laufende Aufgaben sind nicht verfügbar",
							)}
							error={running.error}
							onRetry={running.refetch}
							retrying={running.fetching}
						/>
					) : running.pending ? (
						<PendingRows
							label={germanCopy(
								"Loading running work",
								"Laufende Aufgaben werden geladen",
							)}
						/>
					) : (
						!running.rows.length && (
							<p>
								{germanCopy(
									"Nothing is running now.",
									"Zurzeit läuft keine Aufgabe.",
								)}
							</p>
						)
					)}
					{groups.map((id) => (
						<div key={id ?? "unfiled"} className="grid min-w-0 gap-2">
							<h3 className="font-semibold">
								{portfolio.data?.data.find((row) => row.project.id === id)
									?.project.name ??
									attention.data?.projects.find((project) => project.id === id)
										?.name ??
									germanCopy("No area assigned", "Keinem Bereich zugeordnet")}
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
				<Section
					title={germanCopy(
						"Live and held",
						"Veröffentlicht und zurückgestellt",
					)}
				>
					<p className="text-kumo-subtle">
						{germanCopy(
							"Dated reports from each area’s lead. A finished task alone does not prove it is live.",
							"Berichte der Bereichsleitungen mit Datum. Auch bei einer erledigten Aufgabe kann die Veröffentlichung noch ausstehen.",
						)}
					</p>
					{portfolio.isError ? (
						<WorkReadFailure
							title={germanCopy(
								"Release reports unavailable",
								"Berichte zu Veröffentlichungen sind nicht verfügbar",
							)}
							error={portfolio.error}
							onRetry={() => portfolio.refetch()}
						/>
					) : portfolio.isPending ? (
						<PendingRows
							label={germanCopy(
								"Loading release reports",
								"Berichte werden geladen",
							)}
						/>
					) : (
						!releases.length && (
							<p>
								{germanCopy(
									"No live or held release report recorded. Deployment state is unknown.",
									"Es liegen keine Berichte vor. Ob die Änderungen veröffentlicht wurden, ist unbekannt.",
								)}
							</p>
						)
					)}
					<ul className="grid gap-2">
						{releases.map((release, index) => (
							<li key={`${release.area}:${index}`}>
								<strong>
									{release.state === "live"
										? germanCopy("Live", "Veröffentlicht")
										: germanCopy("Held", "Zurückgestellt")}
								</strong>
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
