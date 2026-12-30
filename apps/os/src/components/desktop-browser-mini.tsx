import {
	DotsSixVertical,
	Minus,
	Monitor,
	SidebarSimple,
} from "@phosphor-icons/react";
import {
	createContext,
	useContext,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import type { PlayerBox } from "./browser-player-layout";
import {
	PersonBrowserIcon,
	personTabLabel,
	usePersonBrowserTabs,
} from "./person-browser-tabs";
import { useFloatingPlayer } from "./use-floating-player";

/** The side panel beside a chat, as far as a mini player over the chat needs it. */
export type MiniPlayerPanel = {
	open: boolean;
	/** The panel shows the person's own tab now. */
	showsPerson: boolean;
	showPerson: () => void;
	/** The panel shows the tab a tedi opened now. */
	showsAgent: boolean;
	/** Null where the panel has no place for it. */
	showAgent: (() => void) | null;
};
/** Null in a side chat: only the main chat of a page has a mini player. */
export const MiniPlayerPanelContext = createContext<MiniPlayerPanel | null>(
	null,
);

/** The chat whose panel closed on the person's tab; the tab floats only there. */
let floating: { chat: string; tab: number } | null = null;
const boxes: Record<"person" | "agent", PlayerBox | null> = {
	person: null,
	agent: null,
};
const listeners = new Set<() => void>();
function setFloating(next: typeof floating) {
	if (next?.chat === floating?.chat && next?.tab === floating?.tab) return;
	floating = next;
	for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => void listeners.delete(listener);
}
/** The person closed the panel on this tab, so it must not open by itself. */
export const personTabFloats = (tab: number) => floating?.tab === tab;
/** The same for the tab a tedi opened. Showing it in the panel ends this. */
let agentFloats = false;
export const agentTabFloats = () => agentFloats;

/** Whether Tedix Desktop has a tab a tedi opened from the chat on screen. */
function useAgentTabHere() {
	return useSyncExternalStore(
		(changed) => {
			const observer = new MutationObserver(changed);
			observer.observe(document.documentElement, {
				attributeFilter: ["data-tedix-desktop-browser-in-chat"],
			});
			return () => observer.disconnect();
		},
		() =>
			document.documentElement.hasAttribute(
				"data-tedix-desktop-browser-in-chat",
			),
	);
}

/**
 * Tedix Desktop's browser tabs over the messages of one chat, while the side
 * panel does not show them. Desktop lays the page itself over the element this
 * marks and keeps it inside this area.
 */
export function DesktopBrowserMini({
	workspaceId,
	conversationId,
	createdId = null,
}: {
	/** Tells one workspace's new chat from another's. */
	workspaceId?: string;
	conversationId: string | null;
	/** The id a new chat was just given, before the page's address has it. */
	createdId?: string | null;
}) {
	const panel = useContext(MiniPlayerPanelContext);
	const person = usePersonBrowserTabs();
	const agentHere = useAgentTabHere();
	const chat = conversationId ?? `new:${workspaceId}`;
	const floats = useSyncExternalStore(subscribe, () => floating);
	const { selected } = person;

	const showedPerson = useRef(false);
	const showedAgent = useRef(false);
	const open = panel?.open ?? false;
	const showsPerson = panel?.showsPerson ?? false;
	const showsAgent = panel?.showsAgent ?? false;
	useEffect(() => {
		if (open) {
			showedAgent.current = showsAgent;
			if (showsAgent) agentFloats = false;
		} else if (showedAgent.current) {
			showedAgent.current = false;
			agentFloats = true;
		}
	}, [open, showsAgent]);
	useEffect(() => {
		if (!panel) return;
		if (open) {
			showedPerson.current = showsPerson;
			if (showsPerson) setFloating(null);
		} else if (showedPerson.current) {
			showedPerson.current = false;
			if (selected !== null) setFloating({ chat, tab: selected });
		}
	}, [panel, open, showsPerson, selected, chat]);
	const created = conversationId === null ? createdId : null;
	useEffect(() => {
		if (created && floating?.chat === chat)
			setFloating({ ...floating, chat: created });
	}, [created, chat]);
	useEffect(() => {
		if (person.available && selected !== floating?.tab) setFloating(null);
	}, [person.available, selected]);

	const area = useRef<HTMLDivElement>(null);
	const shown = panel !== null && person.available;
	useLayoutEffect(() => {
		if (shown) return keepAboveEmptyChat(area.current!);
	}, [shown]);

	if (!panel || !shown) return null;
	const tab = person.tabs.find(({ key }) => key === selected);
	const here =
		floats !== null &&
		floats.tab === selected &&
		(floats.chat === chat || floats.chat === created);
	return (
		<div
			ref={area}
			// Tedix Desktop keeps the page itself inside this rectangle too.
			data-tedix-browser-area=""
			className="pointer-events-none absolute inset-0 z-20 overflow-hidden"
		>
			{tab && here && !panel.open ? (
				<MiniPlayer
					key={`person:${tab.key}`}
					kind="person"
					label={personTabLabel(tab)}
					icon={<PersonBrowserIcon tab={tab} />}
					onShowInPanel={panel.showPerson}
				/>
			) : null}
			{agentHere && !panel.showsAgent ? (
				<MiniPlayer
					key="agent"
					kind="agent"
					label="Tedi browser"
					icon={<Monitor aria-hidden />}
					onShowInPanel={panel.showAgent}
				/>
			) : null}
		</div>
	);
}

/**
 * An empty chat has no box of its own for messages: its title and message box
 * stand in the middle of the column. The area then ends above that title.
 */
function keepAboveEmptyChat(area: HTMLElement) {
	const frame = area.parentElement!;
	const measure = () => {
		const title =
			getComputedStyle(frame).display === "contents"
				? frame.querySelector('[data-slot="empty-title"]')
				: null;
		const column = area.offsetParent;
		area.style.bottom =
			title && column
				? `${column.getBoundingClientRect().bottom - title.getBoundingClientRect().top + 12}px`
				: "";
	};
	measure();
	const observer = new ResizeObserver(measure);
	observer.observe(frame);
	const column = area.offsetParent;
	if (column) {
		observer.observe(column);
		for (const part of column.children) observer.observe(part);
	}
	return () => observer.disconnect();
}

const corners = {
	northwest: "-top-2 -left-2 cursor-nwse-resize",
	northeast: "-top-2 -right-2 cursor-nesw-resize",
	southwest: "-bottom-2 -left-2 cursor-nesw-resize",
	southeast: "-right-2 -bottom-2 cursor-nwse-resize",
} as const;

function MiniPlayer({
	kind,
	label,
	icon,
	onShowInPanel,
}: {
	kind: "person" | "agent";
	label: string;
	icon: React.ReactNode;
	onShowInPanel: (() => void) | null;
}) {
	const area = useRef<HTMLDivElement>(null);
	const [hidden, setHidden] = useState(false);
	const [saved, setSaved] = useState(boxes[kind]);
	const { frame, ready, start, gestures } = useFloatingPlayer(area, {
		saved,
		save: (box) => {
			boxes[kind] = box;
			setSaved(box);
		},
		startAtTop: kind === "person",
	});
	return (
		<div ref={area} className="pointer-events-none absolute inset-0">
			{hidden ? (
				<Button
					className="pointer-events-auto absolute right-3"
					style={kind === "person" ? { top: 12 } : { bottom: 12 }}
					size="sm"
					variant="secondary"
					onClick={() => setHidden(false)}
				>
					{icon}
					Show browser
				</Button>
			) : ready ? (
				<section
					aria-label="Floating browser"
					className="pointer-events-auto absolute"
					style={frame}
					{...gestures}
				>
					<div className="flex size-full flex-col overflow-hidden rounded-xl border border-kumo-line bg-kumo-base shadow-tedix-raised">
						<div className="flex h-9 shrink-0 items-center gap-1 px-2">
							<div
								className="flex min-w-0 flex-1 cursor-move touch-none items-center gap-1.5 select-none"
								onPointerDown={(event) => start(event, null)}
								onDoubleClick={onShowInPanel ?? undefined}
							>
								<DotsSixVertical aria-hidden className="shrink-0" size={16} />
								{icon}
								<Text
									as="span"
									role="caption"
									className="truncate"
									title={label}
								>
									{label}
								</Text>
							</div>
							{onShowInPanel ? (
								<Button
									size="icon-xs"
									variant="ghost"
									aria-label="Open browser in side panel"
									title="Open browser in side panel"
									onClick={onShowInPanel}
								>
									<SidebarSimple aria-hidden size={16} />
								</Button>
							) : null}
							<Button
								size="icon-xs"
								variant="ghost"
								aria-label="Hide browser"
								title="Hide browser"
								onClick={() => setHidden(true)}
							>
								<Minus aria-hidden size={16} />
							</Button>
						</div>
						<div
							className="min-h-0 flex-1 bg-kumo-tint"
							data-tedix-browser-mini={kind}
						/>
					</div>
					{(Object.keys(corners) as Array<keyof typeof corners>).map(
						(corner) => (
							<div
								key={corner}
								className={`absolute size-4 touch-none ${corners[corner]}`}
								onPointerDown={(event) => start(event, corner)}
							/>
						),
					)}
				</section>
			) : null}
		</div>
	);
}
