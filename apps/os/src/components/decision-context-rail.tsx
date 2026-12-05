import { Text } from "@/components/kumo/text";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import {
	createContext,
	Fragment,
	useContext,
	useDeferredValue,
	useEffect,
	useId,
	useRef,
	useState,
	type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useQuery } from "@tanstack/react-query";
import {
	CaretUpDownIcon,
	InfoIcon,
	SlidersHorizontalIcon,
} from "@phosphor-icons/react";
import { OS_COPY } from "@/shared/os-copy";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Toolbar } from "@/components/kumo/toolbar";
import { Kbd } from "@/components/kumo/kbd";
import {
	Sheet,
	SheetContent,
	SheetHeader,
	SheetTitle,
} from "@/components/kumo/sheet";
import { WorkToolbarTargetContext } from "@/components/deck-presentation-context";
import {
	OsTopbarActionsTargetContext,
	OsTopbarMenuContext,
} from "@/components/os-topbar-actions-context";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";
import {
	PopoverRoot,
	PopoverTrigger,
	PopoverContent,
} from "@/components/kumo/popover";
import {
	Select,
	SelectTrigger,
	SelectContent,
	SelectItem,
} from "@/components/kumo/select";
import { Combobox } from "@/components/kumo/combobox";
import { userProfileQueryOptions } from "@/lib/os-query-options";
import { isTypingEvent } from "@/lib/keyboard";

const RAIL_SECTIONS = [
	"why",
	"source",
	"feedback",
	"style",
	"details",
] as const;

export const DecisionRailContext = createContext<{
	target: HTMLDivElement | null;
	openSection: (id?: string) => void;
	openedBefore: (id: string) => boolean;
	open: boolean;
	phone: boolean;
	toggle: () => void;
	activeSection?: string;
	railId: string;
	surface: "deck" | "feed";
} | null>(null);

/** Shared app context: auxiliary information lives outside the decision column. */
export function DecisionContextRail({
	children,
	surface = "feed",
}: {
	children: ReactNode;
	surface?: "deck" | "feed";
}) {
	const topbarTarget = useContext(OsTopbarActionsTargetContext);
	const menu = useContext(OsTopbarMenuContext);
	const contextTrigger = useRef<HTMLButtonElement>(null);
	const contextId = useId();
	const profile = useQuery(userProfileQueryOptions());
	const key = profile.data?.id
		? `tedix:decision-context:${profile.data.id}`
		: null;
	const [open, setOpen] = useState(false);
	const [shortcutsOpen, setShortcutsOpen] = useState(false);
	const [phone, setPhone] = useState(false);
	const [target, setTarget] = useState<HTMLDivElement | null>(null);
	const [section, setSection] = useState<string>();
	const visited = useRef(new Set<string>());
	useEffect(() => {
		if (!key) return;
		try {
			setOpen(localStorage.getItem(key) === "open");
		} catch {
			setOpen(false);
		}
	}, [key]);
	useEffect(() => {
		const media = matchMedia("(max-width: 639px)");
		const update = () => setPhone(media.matches);
		update();
		media.addEventListener("change", update);
		return () => media.removeEventListener("change", update);
	}, []);
	const changeOpen = (value: boolean) => {
		setOpen(value);
		if (!value) setSection(undefined);
		if (key)
			try {
				localStorage.setItem(key, value ? "open" : "closed");
			} catch {
				/* Browser storage may be disabled. */
			}
	};
	useEffect(() => {
		const shortcut = (event: KeyboardEvent) => {
			if (
				event.defaultPrevented ||
				shortcutsOpen ||
				(surface === "feed" && event.key === "?")
			)
				return;
			if (
				(event.key.toLowerCase() !== "i" && event.key !== "?") ||
				event.metaKey ||
				event.ctrlKey ||
				event.altKey ||
				isTypingEvent(event)
			)
				return;
			event.preventDefault();
			if (event.key === "?") {
				setShortcutsOpen(true);
			} else changeOpen(!open);
		};
		document.addEventListener("keydown", shortcut);
		return () => document.removeEventListener("keydown", shortcut);
	}, [open, key, shortcutsOpen, surface]);
	useEffect(() => {
		if (!open || !target) return;
		const container = target.closest<HTMLElement>("[data-decision-context]");
		const node = section
			? target.querySelector<HTMLElement>(`[data-context-section="${section}"]`)
			: null;
		if (!container) return;
		if (node)
			container.scrollTop +=
				node.getBoundingClientRect().top -
				container.getBoundingClientRect().top -
				parseFloat(getComputedStyle(container).paddingTop);
		else container.scrollTop = 0;
	}, [open, section, target]);
	const shortcutGrid = (
		<div className="fd-shortcut-grid">
			{OS_COPY.feedDeckVisual.shortcutList.map(([key, label]) => (
				<Fragment key={key}>
					<Kbd>{key}</Kbd>
					<span>{label}</span>
				</Fragment>
			))}
		</div>
	);
	// One legend entry point for the whole Deck; cards carry no per-button hints.
	const shortcutHint = surface === "deck" && (
		<p className="fd-shortcut-hint">
			{OS_COPY.feedDeckVisual.shortcutHint[0]} <Kbd>?</Kbd>{" "}
			{OS_COPY.feedDeckVisual.shortcutHint[1]}
		</p>
	);
	const contents = (
		<div
			ref={setTarget}
			className="feed-deck fd-context-sections !rounded-none !bg-transparent !p-0"
		>
			{RAIL_SECTIONS.map((id) => (
				<div key={id} data-rail-slot={id} />
			))}
		</div>
	);
	const trigger = menu ? (
		<DropdownMenuItem onClick={() => changeOpen(true)}>
			<InfoIcon aria-hidden size={18} />
			Info
		</DropdownMenuItem>
	) : (
		<Tooltip>
			<TooltipTrigger
				render={
					<Button
						ref={contextTrigger}
						variant="ghost"
						size="icon"
						aria-label="Decision context"
						aria-haspopup="dialog"
						aria-expanded={open}
						aria-controls={open ? contextId : undefined}
						aria-keyshortcuts="I"
						onClick={() => changeOpen(!open)}
					/>
				}
			>
				<InfoIcon aria-hidden size={20} />
			</TooltipTrigger>
			<TooltipContent>Decision context (I)</TooltipContent>
		</Tooltip>
	);
	return (
		<DecisionRailContext.Provider
			value={{
				target,
				surface,
				open,
				phone,
				toggle: () => changeOpen(!open),
				activeSection: section,
				railId: contextId,
				openSection: (id) => {
					if (id === "shortcuts") {
						setShortcutsOpen(true);
						return;
					}
					setSection(id);
					changeOpen(true);
				},
				openedBefore: (id) => {
					if (open) visited.current.add(id);
					return visited.current.has(id);
				},
			}}
		>
			{topbarTarget
				? createPortal(trigger, topbarTarget)
				: menu
					? null
					: trigger}
			<div className="feed-deck fd-context-layout">
				<div className="fd-context-main">{children}</div>
			</div>
			<Sheet open={open} onOpenChange={changeOpen}>
				<SheetContent
					id={contextId}
					data-decision-context
					size="md"
					className="gap-8 p-4 max-sm:max-h-[80dvh] sm:p-6"
					showCloseButton={false}
					keepMounted
					finalFocus={menu?.anchor ?? contextTrigger}
				>
					<SheetHeader className="flex-row items-center justify-between p-0 sm:p-0">
						<SheetTitle>Decision context</SheetTitle>
						<Button
							variant="ghost"
							size="sm"
							className="min-h-11"
							aria-label="Close decision context"
							onClick={() => changeOpen(false)}
						>
							Done
						</Button>
					</SheetHeader>
					{contents}
					{shortcutHint}
				</SheetContent>
			</Sheet>
			<Sheet open={shortcutsOpen} onOpenChange={setShortcutsOpen}>
				<SheetContent className="feed-deck fd-shortcut-sheet">
					<SheetHeader>
						<SheetTitle>{OS_COPY.feedDeckVisual.shortcutsTitle}</SheetTitle>
					</SheetHeader>
					{shortcutGrid}
				</SheetContent>
			</Sheet>
		</DecisionRailContext.Provider>
	);
}

export function useDecisionRailPhone() {
	return Boolean(useContext(DecisionRailContext)?.phone);
}

export function DecisionContextToolbar({
	children,
	filters,
	activeFilterCount = 0,
}: {
	children?: ReactNode;
	filters?: ReactNode;
	activeFilterCount?: number;
}) {
	const rail = useContext(DecisionRailContext);
	const target = useContext(WorkToolbarTargetContext);
	if (!children && !filters) return null;
	const activeCount = activeFilterCount > 0 ? activeFilterCount : 0;
	const toolbar = (
		<div className="feed-deck fd-app-toolbar">
			{children}
			{filters &&
				(rail?.phone ? (
					<PopoverRoot>
						<PopoverTrigger
							render={
								activeCount > 0 ? (
									<Button
										variant="ghost"
										size="sm"
										aria-label={`Filters (${activeCount} active)`}
										className="min-h-11 gap-1.5 px-2.5"
									/>
								) : (
									<Button variant="ghost" size="icon" aria-label="Filters" />
								)
							}
						>
							<SlidersHorizontalIcon size={20} aria-hidden="true" />
							{activeCount > 0 ? (
								<Badge
									variant="primary"
									aria-hidden="true"
									data-active-filter-count={activeCount}
									className="min-w-5 justify-center px-1.5 tabular-nums"
								>
									{activeCount}
								</Badge>
							) : null}
						</PopoverTrigger>
						<PopoverContent align="end" className="fd-mobile-filters p-1">
							{filters}
						</PopoverContent>
					</PopoverRoot>
				) : (
					<div className="fd-toolbar-filters">{filters}</div>
				))}
		</div>
	);
	return target ? createPortal(toolbar, target) : toolbar;
}

export function DecisionFilterChip({
	label,
	ariaLabel,
	value,
	onValueChange,
	options,
	searchable = false,
	inToolbar = false,
}: {
	label: ReactNode;
	ariaLabel: string;
	value: string;
	onValueChange: (value: string) => void;
	options: { value: string; label: string | undefined }[];
	searchable?: boolean;
	inToolbar?: boolean;
}) {
	if (searchable && options.length > 8) {
		return (
			<Combobox
				items={options}
				value={options.find((option) => option.value === value)}
				isItemEqualToValue={(a, b) => a.value === b.value}
				onValueChange={(option) => {
					if (option) onValueChange(option.value);
				}}
			>
				<Combobox.Trigger
					render={
						inToolbar ? (
							<Toolbar.Button className="fd-filter-chip justify-between gap-1.5 px-2.5 font-normal" />
						) : (
							<Button variant="ghost" size="sm" className="fd-filter-chip" />
						)
					}
					aria-label={ariaLabel}
				>
					{label}
					<Combobox.Icon className="flex shrink-0 items-center text-kumo-subtle">
						<CaretUpDownIcon aria-hidden className="size-4 fill-current" />
					</Combobox.Icon>
				</Combobox.Trigger>
				<Combobox.Content className="fd-filter-options w-56 max-w-[calc(100vw-2rem)] p-1 z-(--tedix-layer-dropdown)">
					<Combobox.Input
						aria-label="Find a project"
						placeholder="Find a project…"
						className="mt-0 px-2 first:mb-1"
					/>
					<Combobox.Empty>No projects found</Combobox.Empty>
					<Combobox.List>
						{(option: (typeof options)[number]) => (
							<Combobox.Item
								key={option.value}
								value={option}
								className="mx-0 min-h-8 items-center px-2 py-1 type-tedix-control max-sm:min-h-11 coarse:min-h-11"
							>
								{option.label}
							</Combobox.Item>
						)}
					</Combobox.List>
				</Combobox.Content>
			</Combobox>
		);
	}
	return (
		<Select
			value={value}
			inputRef={(input) => input?.setAttribute("aria-label", ariaLabel)}
			onValueChange={(next) => {
				if (next !== null) onValueChange(next);
			}}
			items={options}
		>
			<SelectTrigger
				variant={inToolbar ? "toolbar" : "default"}
				size="sm"
				aria-label={ariaLabel}
				className={
					inToolbar
						? "fd-filter-chip"
						: "fd-filter-chip border-0 bg-transparent ring-0"
				}
			>
				{label}
			</SelectTrigger>
			<SelectContent
				align="start"
				alignItemWithTrigger={false}
				aria-label={ariaLabel}
				className="fd-filter-options w-56 max-w-[calc(100vw-2rem)] p-1"
			>
				{options.map((option) => (
					<SelectItem
						key={option.value}
						value={option.value}
						className="mx-0 min-h-8 px-2 py-1"
					>
						{option.label}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}

export function DecisionContextSection({
	title,
	children,
	trigger = false,
	sectionId,
	defaultOpen = false,
}: {
	title: ReactNode;
	children: ReactNode;
	trigger?: boolean;
	sectionId?: string;
	defaultOpen?: boolean;
}) {
	const rail = useContext(DecisionRailContext);
	const generatedId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
	const id =
		sectionId ??
		(title === "Feedback"
			? "feedback"
			: title === "Activity preferences"
				? "seen"
				: generatedId);
	const slot = RAIL_SECTIONS.some((section) => section === id) ? id : "details";
	const painted = useDeferredValue(true, false);
	if (!rail)
		return (
			<section>
				<Text as="h3" role="section" weight="semibold" tone="strong">
					{title}
				</Text>
				{children}
			</section>
		);
	const expanded = rail.open && rail.activeSection === id;
	// A closed rail fills in a new card's sections after the card is on screen.
	const show = rail.open || painted;
	return (
		<>
			{trigger && (
				<Button
					variant="ghost"
					aria-expanded={expanded}
					aria-controls={expanded ? `${rail.railId}-${id}` : undefined}
					onClick={() => (expanded ? rail.toggle() : rail.openSection(id))}
				>
					{title}
				</Button>
			)}
			{rail.target &&
				show &&
				createPortal(
					<section
						id={`${rail.railId}-${id}`}
						data-context-section={id}
						hidden={
							rail.surface === "deck" &&
							slot === "details" &&
							rail.activeSection !== "details" &&
							rail.activeSection !== id
						}
						className="fd-context-section"
						onPointerDown={(event) => event.stopPropagation()}
						onPointerMove={(event) => event.stopPropagation()}
						onPointerUp={(event) => event.stopPropagation()}
						onTouchStart={(event) => event.stopPropagation()}
						onTouchEnd={(event) => event.stopPropagation()}
						onKeyDown={(event) => {
							if (event.key.toLowerCase() !== "i" && event.key !== "Escape")
								event.stopPropagation();
						}}
					>
						{trigger && !defaultOpen ? (
							<Collapsible
								open={rail.activeSection === id}
								onOpenChange={(open) => rail.openSection(open ? id : undefined)}
							>
								<Text as="h3" role="section" weight="semibold" tone="strong">
									<CollapsibleDefaultTrigger>{title}</CollapsibleDefaultTrigger>
								</Text>
								<CollapsibleDefaultContent>
									{children}
								</CollapsibleDefaultContent>
							</Collapsible>
						) : (
							<>
								<Text as="h3" role="section" weight="semibold" tone="strong">
									{title}
								</Text>
								{children}
							</>
						)}
					</section>,
					rail.target.querySelector(`[data-rail-slot="${slot}"]`)!,
				)}
		</>
	);
}
