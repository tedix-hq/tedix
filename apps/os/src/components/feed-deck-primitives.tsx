import { HarnessMark } from "@/assets/harness-marks";
import type { ComponentProps } from "react";
import { DecisionContextSection } from "@/components/decision-context-section";
import { DecisionRailContext } from "@/components/decision-rail-context";
import type {
	WorkActorReference,
	WorkContributionSource,
} from "@tedix/api-contract/schemas/os-work-actor";
import {
	cloneElement,
	createContext,
	useContext,
	useDeferredValue,
	useLayoutEffect,
	useRef,
	type ReactElement,
	type ReactNode,
	type RefCallback,
} from "react";
import { FileTextIcon, CaretRightIcon } from "@phosphor-icons/react";
import {
	Dialog,
	DialogContent,
	DialogTitle,
	DialogTrigger,
} from "./kumo/dialog";
import { Kbd } from "@/components/kumo/kbd";
import { Button } from "@/components/kumo/button";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";
import {
	WorkActorAvatar,
	WorkActorDirectoryContext,
} from "@/components/work-actor-avatar";
import { resolveWorkContributor } from "@/lib/work-actor";
import { Card } from "@/components/kumo/card";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { cn } from "@/lib/utils";
import { OS_COPY } from "@/shared/os-copy";
import "./feed-deck.css";

export function FeedDeckDisclosure({
	title,
	label,
	children,
	className,
	keepMounted = true,
	open,
	onOpenChange,
	inline = false,
}: {
	/** Stay on the card even when a context rail is mounted. */
	inline?: boolean;
	title: ReactNode;
	label?: string;
	children: ReactNode;
	className?: string;
	keepMounted?: boolean;
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
}) {
	const rail = useContext(DecisionRailContext);
	// A new card shows closed disclosures first and fills them in on the next render.
	const painted = useDeferredValue(true, false);
	if (rail && !inline)
		return (
			<DecisionContextSection
				sectionId="details"
				title={
					className === "fd-action-details" ? (
						(label ?? title)
					) : (
						<>
							<CaretRightIcon className="fd-details-chevron" size={12} />
							{label ?? title}
						</>
					)
				}
				defaultOpen
			>
				{children}
			</DecisionContextSection>
		);
	return (
		<Collapsible
			className={cn("fd-disclosure", className)}
			aria-label={label}
			open={open}
			onOpenChange={onOpenChange}
		>
			<CollapsibleDefaultTrigger>{title}</CollapsibleDefaultTrigger>
			{(painted || open) && (
				<CollapsibleDefaultContent keepMounted={keepMounted}>
					{children}
				</CollapsibleDefaultContent>
			)}
		</Collapsible>
	);
}

/**
 * A control whose keyboard shortcut lives in its tooltip, not in its label.
 * The button keeps the width of its text, so hover and focus never shift the
 * row; the tooltip opens on hover and keyboard focus and stays away from touch.
 */
export function ShortcutTooltip({
	label,
	shortcut,
	keyshortcuts,
	children,
}: {
	label: ReactNode;
	/** The key as people see it on the keyboard, e.g. "→" or "L". */
	shortcut: string;
	/** The same key in the ARIA format, e.g. "ArrowRight". */
	keyshortcuts?: string;
	children: ReactElement<{ "aria-keyshortcuts"?: string }>;
}) {
	// A new card shows its controls first; their tooltips attach on the next
	// render, before anyone can hover or focus them.
	const ready = useDeferredValue(true, false);
	// Attaching the tooltip replaces the control's element. On a slow device a
	// keyboard user can focus it first; move that focus to the new element.
	const refocus = useRef(false);
	const trigger = useRef<HTMLButtonElement>(null);
	useLayoutEffect(() => {
		if (refocus.current) trigger.current?.focus({ preventScroll: true });
		refocus.current = false;
	}, [ready]);
	if (!ready)
		return cloneElement(
			children as ReactElement<{
				"aria-keyshortcuts"?: string;
				ref?: RefCallback<HTMLElement>;
			}>,
			{
				"aria-keyshortcuts": keyshortcuts ?? shortcut,
				ref: (node) => () => {
					refocus.current = document.activeElement === node;
				},
			},
		);
	return (
		<Tooltip>
			<TooltipTrigger
				ref={trigger}
				render={children}
				aria-keyshortcuts={keyshortcuts ?? shortcut}
			/>
			<TooltipContent className="fd-shortcut-tip">
				<span>{label}</span>
				<Kbd>{shortcut}</Kbd>
			</TooltipContent>
		</Tooltip>
	);
}

export const ProposerContext = createContext<{
	project?: string;
	/** When known, the project name links to its page. */
	projectId?: string;
	/** When known, the card links to its Work item record. */
	workItemId?: string;
	workItemTitle?: string;
	requestingHarness?: ComponentProps<typeof HarnessMark>["harness"];
	actor?: WorkActorReference;
	source?: WorkContributionSource;
}>({});

export function ProposerChip({
	name,
	actor,
	detail,
}: {
	name: string;
	actor?: WorkActorReference;
	detail?: ReactNode;
}) {
	const context = useContext(ProposerContext);
	const project = context.project;
	const identity = actor ?? context.actor;
	const directory = useContext(WorkActorDirectoryContext);
	const resolved = resolveWorkContributor(identity, name, directory);
	return (
		<div className="fd-proposer">
			{context.requestingHarness ? (
				<span className="work-actor fd-avatar" aria-hidden="true">
					<span
						className="work-actor-mark"
						data-harness={context.requestingHarness}
					>
						<HarnessMark harness={context.requestingHarness} />
					</span>
				</span>
			) : (
				<WorkActorAvatar
					actor={identity}
					name={name}
					className="fd-avatar"
					detail={`${resolved.name}${identity?.harness ? " session" : ""}${project ? ` · ${project}` : ""}`}
				/>
			)}
			<div>
				<Text
					weight="medium"
					title={context.requestingHarness ? name : resolved.label}
				>
					{context.requestingHarness ? name : resolved.label}
				</Text>
				{(detail || project || context.workItemId) && (
					<div className="fd-proposer-meta flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-kumo-subtle type-tedix-label">
						{project ? (
							context.projectId ? (
								<Link
									href={`/work/projects/${context.projectId}`}
									variant="record"
									className="max-sm:max-w-full"
								>
									<span className="max-sm:truncate">{project}</span>
								</Link>
							) : (
								<span className="max-sm:truncate">{project}</span>
							)
						) : null}
						{detail ? <span className="max-sm:truncate">{detail}</span> : null}
						{context.workItemId ? (
							<Link
								href={`/work/items/${context.workItemId}`}
								variant="record"
								className="min-w-0 max-sm:max-w-full"
							>
								<span className="max-sm:truncate">
									{context.workItemTitle ?? OS_COPY.workHome.openWork}
								</span>
							</Link>
						) : null}
					</div>
				)}
			</div>
		</div>
	);
}

export function FeedDeckCard({
	children,
	className,
}: {
	children: ReactNode;
	className?: string;
}) {
	return (
		<Card tone="raised" className={cn("fd-card", className)}>
			{children}
		</Card>
	);
}

export function RichPreview({
	title,
	href,
	summary,
	image,
	imageAlt = "",
}: {
	title: string;
	href: string;
	summary?: string;
	image?: string;
	imageAlt?: string;
}) {
	const caption = (
		<span className="fd-preview-copy">
			<span className="fd-preview-title">{title}</span>
			{summary && <span className="fd-preview-summary">{summary}</span>}
		</span>
	);
	if (image)
		return (
			<div className="fd-preview fd-image-post">
				<Dialog>
					<DialogTrigger
						render={
							<Button
								type="button"
								variant="ghost"
								multiline
								className="w-full cursor-zoom-in !p-0"
								aria-label={`Enlarge ${title}`}
							/>
						}
					>
						<img
							src={image}
							alt={imageAlt}
							loading="lazy"
							className="fd-preview-image"
						/>
					</DialogTrigger>
					<DialogContent size="xl">
						<DialogTitle className="pe-10">{title}</DialogTitle>
						<img
							src={image}
							alt={imageAlt}
							className="mx-auto max-h-[70dvh] max-w-full object-contain"
						/>
					</DialogContent>
				</Dialog>
				<Link variant="plain" href={href}>
					{caption}
				</Link>
			</div>
		);
	return (
		<Link href={href} variant="plain" className="fd-preview">
			<span className="fd-preview-mark" aria-hidden="true">
				<FileTextIcon size={26} weight="light" />
			</span>
			{caption}
		</Link>
	);
}

export function DeckClosure({
	title = OS_COPY.feedDeckVisual.clear,
	summary,
	streak,
	onHistory,
}: {
	title?: ReactNode;
	summary?: ReactNode;
	streak?: ReactNode;
	onHistory?: () => void;
}) {
	const rail = useContext(DecisionRailContext);
	return (
		<section className="fd-closure" role="status">
			<div className="fd-closure-mark" aria-hidden="true">
				<svg width="24" height="24" viewBox="0 0 24 24" fill="none">
					<path
						d="m5 12 4 4L19 6"
						stroke="currentColor"
						strokeWidth="2"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				</svg>
			</div>
			<Text as="h2" className="fd-closure-title">
				{title}
			</Text>
			<Text className="fd-closure-summary">
				{summary ?? OS_COPY.feedDeckVisual.nothingWaiting}
			</Text>
			{streak && (
				<Text role="label" tone="secondary" className="fd-streak">
					{streak}
				</Text>
			)}
			{rail || onHistory ? (
				<Link
					href="#decision-history"
					variant="plain"
					onClick={(event) => {
						event.preventDefault();
						if (onHistory) onHistory();
						else rail?.openSection("history");
					}}
				>
					{OS_COPY.feedDeckVisual.decisionHistory}
				</Link>
			) : (
				<Link href="/work?tab=done" variant="plain">
					{OS_COPY.feedDeckVisual.decisionHistory}
				</Link>
			)}
		</section>
	);
}
