import "./workspace-app-cards.css";
import { AppWindow, Cards } from "@phosphor-icons/react";
import type { CardReviewConfig } from "@tedix/api-contract/schemas/os-card-review";
import type { OsGadget } from "@tedix/api-contract/schemas/os-gadgets";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useRef } from "react";
import { Badge } from "@/components/kumo/badge";
import { IconFrame } from "@/components/kumo/icon-frame";
import { Link } from "@/components/kumo/link";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { cardReviewConfigFromManifest } from "@tedix/api-contract/utils/card-review-manifest";
import {
	cardSheetsForSource,
	type SheetBody,
	sourceParts,
} from "@tedix/api-contract/utils/card-review-sheet";
import {
	appClientErrorStatusQueryOptions,
	canvasGadgetDetailQueryOptions,
} from "@/lib/query-options/workspace-apps";
import {
	canvasOutputsQueryOptions,
	outputDetailQueryOptions,
} from "@/lib/query-options/workspaces";
import { useSeen } from "@/lib/use-seen";
import { ResourceCard } from "@/components/resource-card";
import {
	appKindLabel,
	appPurpose,
	cardReviewSummary,
	cardsWaitingLabel,
} from "@/lib/workspace-apps";

/**
 * The apps of a workspace, shown first in the Resources pane as large cards:
 * a small preview of what the app shows now, its name and purpose, a status
 * line and an Open button. Apps are the main thing a person works in, so they
 * read as places to go rather than as rows in a list.
 */
export function WorkspaceAppCards({
	workspaceId,
	gadgets,
	selectedGadgetId,
	onOpen,
}: {
	workspaceId: string;
	gadgets: readonly Pick<OsGadget, "id" | "name" | "description">[];
	selectedGadgetId: string | null;
	onOpen: (gadgetId: string) => void;
}) {
	return (
		<ul className="workspace-app-cards" data-count={gadgets.length}>
			{gadgets.map((gadget) => (
				<li key={gadget.id} className="min-w-0">
					<WorkspaceAppCard
						workspaceId={workspaceId}
						gadget={gadget}
						selected={selectedGadgetId === gadget.id}
						onOpen={() => onOpen(gadget.id)}
					/>
				</li>
			))}
		</ul>
	);
}

export function WorkspaceAppCard({
	workspaceId,
	workspaceName,
	gadget,
	selected,
	onOpen,
	layout = "grid",
}: {
	workspaceId: string;
	/**
	 * Set in the Files library, where apps sit beside files from every
	 * workspace: the card then names its workspace and takes a file's shape.
	 */
	workspaceName?: string;
	gadget: Pick<OsGadget, "id" | "name" | "description">;
	selected: boolean;
	onOpen?: () => void;
	layout?: "grid" | "list";
}) {
	// In the library, the preview and error mark are read once the card is on
	// screen.
	const inLibrary = workspaceName !== undefined;
	const card = useRef<HTMLDivElement>(null);
	const seen = useSeen(card) || !inLibrary;
	const detail = useQuery({
		...canvasGadgetDetailQueryOptions(workspaceId, gadget.id),
		enabled: seen,
	});
	const manifest = detail.data?.currentRevision?.manifest;
	const review = cardReviewConfigFromManifest(manifest);
	const config = review.kind === "ok" ? review.config : null;
	const summary = useCardReviewSummary(config);
	const errorStatus = useQuery({
		...appClientErrorStatusQueryOptions(workspaceId, gadget.id),
		enabled: seen,
	});
	const failingSince = errorStatus.data?.failingSinceRevision ?? null;
	const purpose = appPurpose(gadget, manifest, config);
	const status = config
		? summary
			? cardsWaitingLabel(summary.waiting)
			: "Counting cards…"
		: detail.data
			? appKindLabel(manifest)
			: null;

	const failing = failingSince !== null && (
		<Text
			as={inLibrary ? "span" : "p"}
			role="label"
			tone="error"
			className={inLibrary ? "m-0 shrink-0" : "m-0"}
			data-workspace-app-failing
		>
			Failing since revision {failingSince}
		</Text>
	);

	return (
		<ResourceCard
			ref={card}
			openLabel="Open app"
			layout={layout}
			bodyClassName={
				inLibrary && layout === "grid"
					? "grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3"
					: undefined
			}
			title={inLibrary ? undefined : gadget.name}
			label={`Open ${gadget.name}`}
			selected={selected}
			onOpen={onOpen}
			resourceId={gadget.id}
			preview={
				!config && manifest?.preview ? (
					<img
						src={manifest.preview.image}
						alt={manifest.preview.alt}
						className="h-full w-full object-cover object-top"
						loading="lazy"
					/>
				) : config ? (
					<div className="workspace-app-preview h-full">
						{summary === null ? (
							<Skeleton className="h-full w-full" />
						) : summary.next ? (
							<span className="workspace-app-preview-card" aria-hidden>
								<span className="flex min-w-0 items-center gap-2">
									<Badge variant="secondary">{summary.next.channel}</Badge>
									<Text
										as="span"
										role="label"
										tone="strong"
										weight="medium"
										className="min-w-0 truncate"
									>
										{summary.next.who ||
											sourceParts(summary.next.sourceText).label}
									</Text>
								</span>
								<Text
									as="span"
									role="label"
									tone="secondary"
									className="line-clamp-2"
								>
									{summary.next.why}
								</Text>
								<span className="workspace-app-preview-actions">
									<span>Useful</span>
									<span>Not useful</span>
									<span>Do it</span>
								</span>
							</span>
						) : (
							<span className="workspace-app-preview-empty" aria-hidden>
								<Cards size={28} />
								<Text as="span" role="label" tone="secondary">
									All caught up
								</Text>
							</span>
						)}
					</div>
				) : inLibrary ? (
					<div className="grid h-full place-items-center bg-kumo-elevated text-kumo-subtle">
						<AppWindow aria-hidden size={28} />
					</div>
				) : undefined
			}
		>
			{inLibrary ? (
				<>
					<IconFrame size={layout === "grid" ? "sm" : "md"}>
						<AppWindow size={layout === "grid" ? 16 : 18} />
					</IconFrame>
					<span className="grid min-w-0 flex-1 gap-0.5">
						<Link
							href={`/workspace/${workspaceId}?pane=workpiece&workpiece=gadget%3A${gadget.id}`}
							variant="record"
							className="output-card-record w-fit max-w-full wrap-anywhere type-tedix-body aria-[current=page]:font-medium"
						>
							{gadget.name}
						</Link>
						<Text
							as="span"
							role="label"
							tone="secondary"
							className="truncate"
							title={purpose ?? undefined}
						>
							{workspaceName}
							{purpose ? ` · ${purpose}` : ""}
						</Text>
						{/* Details read on scroll fill this reserved line, so nothing
						    already on screen moves. */}
						<span className="flex h-lh min-w-0 justify-between gap-2 type-tedix-label">
							<Text
								as="span"
								role="label"
								tone="secondary"
								className="truncate"
								data-workspace-app-status
							>
								{status !== "App" ? status : null}
							</Text>
							{failing}
						</span>
					</span>
				</>
			) : (
				<>
					{purpose && (
						<Text as="p" role="body" tone="secondary" className="m-0">
							{purpose}
						</Text>
					)}
					{failing}
					{status && (
						<Text
							as="p"
							role="label"
							tone="secondary"
							className="m-0"
							data-workspace-app-status
						>
							{status}
						</Text>
					)}
				</>
			)}
		</ResourceCard>
	);
}

/**
 * Card review's current queue, read through the same queries the app itself
 * uses, so opening the app afterwards reuses this cache.
 */
function useCardReviewSummary(config: CardReviewConfig | null) {
	const sources = config?.sources ?? [];
	const lists = useQueries({
		queries: sources.map((source) =>
			canvasOutputsQueryOptions(source.workspaceId),
		),
	});
	const sheetIds = [
		...new Set(
			sources.flatMap((source, index) =>
				cardSheetsForSource(source, lists[index]?.data?.items ?? []).map(
					(sheet) => sheet.id,
				),
			),
		),
	];
	const details = useQueries({
		queries: sheetIds.map((id) => outputDetailQueryOptions(id)),
	});
	if (!config) return null;
	const sheets = new Map<string, SheetBody>();
	sheetIds.forEach((id, index) => {
		const content = details[index]?.data?.currentRevision.content;
		if (content?.kind === "sheet")
			sheets.set(id, { columns: content.columns, rows: content.rows });
	});
	return cardReviewSummary(
		config,
		lists.map((list) => list.data?.items),
		sheets,
	);
}
