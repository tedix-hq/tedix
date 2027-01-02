import { CircleNotch, Monitor, Record, Robot, X } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
} from "@/components/kumo/dropdown-menu";
import { Text } from "@/components/kumo/text";
import { osQuery } from "@/lib/os-query-options";

type BrowserTab = {
	key: number;
	title: string;
	origin: string;
	loading: boolean;
	/** Older desktop apps cannot record a tab. */
	recording?: boolean;
	/** The site's icon as a small PNG. Older desktop apps send none. */
	icon?: string | null;
	tedi?: true;
};

const attribute = "data-tedix-person-browser";
type Snapshot = {
	selected: number | null;
	tabs: BrowserTab[];
	/** The panel has no room for the page. Older desktop apps never say so. */
	cramped?: boolean;
	/** A tab outside this panel needs the open chat's name. Older desktop apps never say so. */
	floating?: boolean;
	/** The desktop browser can open a GitHub pull request directly. */
	pullRequests?: boolean;
};

export function usePersonBrowserTabs() {
	const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
	useEffect(() => {
		const root = document.documentElement;
		const update = () => {
			const raw = root.getAttribute(attribute);
			setSnapshot(raw ? (JSON.parse(raw) as Snapshot) : null);
		};
		const observer = new MutationObserver(update);
		observer.observe(root, { attributeFilter: [attribute] });
		update();
		return () => observer.disconnect();
	}, []);
	return {
		available: snapshot !== null,
		tabs: snapshot?.tabs ?? [],
		selected: snapshot?.selected ?? null,
		cramped: snapshot?.cramped ?? false,
		floating: snapshot?.floating ?? false,
		pullRequests: snapshot?.pullRequests === true,
	};
}

export function PersonBrowserMenu({
	available,
	openTabs = [],
	onShowTab,
}: {
	available: boolean;
	/** Tabs that are open behind a closed panel. */
	openTabs?: readonly BrowserTab[];
	onShowTab?: () => void;
}) {
	if (!available) {
		return (
			<DropdownMenuItem disabled>
				<Monitor aria-hidden />
				Browser requires Tedix Desktop
			</DropdownMenuItem>
		);
	}
	return (
		<DropdownMenuGroup>
			<DropdownMenuLabel>Browser</DropdownMenuLabel>
			<DropdownMenuItem data-tedix-person-browser-action="default">
				<Monitor aria-hidden />
				Default (saved sign-ins)
			</DropdownMenuItem>
			<DropdownMenuItem data-tedix-person-browser-action="private">
				<Monitor aria-hidden />
				Private
			</DropdownMenuItem>
			{openTabs.map((tab) => (
				<DropdownMenuItem
					key={tab.key}
					data-tedix-person-browser-action={`select:${tab.key}`}
					onClick={onShowTab}
				>
					<PersonBrowserIcon tab={tab} />
					<span className="max-w-56 truncate">Show {personTabLabel(tab)}</span>
				</DropdownMenuItem>
			))}
		</DropdownMenuGroup>
	);
}

export function personTabLabel(tab: BrowserTab) {
	return tab.title || tab.origin || "New tab";
}

/** Stands in for the tab's icon while Tedix Desktop records the tab. */
export function RecordingIcon() {
	return (
		<Record
			aria-label="Recording"
			weight="fill"
			className="animate-pulse text-kumo-danger motion-reduce:animate-none"
		/>
	);
}

/** Recording, loading, or the icon of the site in the tab. */
export function PersonBrowserIcon({ tab }: { tab: BrowserTab }) {
	if (tab.recording) return <RecordingIcon />;
	if (tab.loading)
		return <CircleNotch aria-label="Loading" className="animate-spin" />;
	if (tab.tedi) return <Robot aria-hidden className="shrink-0" />;
	// Only an image made on this Mac, never an address the site chose.
	return tab.icon?.startsWith("data:image/png;base64,") ? (
		<img alt="" className="size-4 shrink-0 rounded-sm" src={tab.icon} />
	) : (
		<Monitor aria-hidden className="shrink-0" />
	);
}

export function PersonBrowserTab({
	tab,
	active,
	onSelect,
}: {
	tab: BrowserTab;
	active: boolean;
	onSelect: () => void;
}) {
	const item = useRef<HTMLSpanElement>(null);
	useEffect(() => {
		if (active)
			item.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
	}, [active]);
	const label = personTabLabel(tab);
	return (
		<span
			ref={item}
			className={`flex shrink-0 items-center rounded-md ${active ? "bg-kumo-tint" : ""}`}
		>
			<Button
				role="tab"
				aria-selected={active}
				size="sm"
				variant="ghost"
				title={tab.origin || label}
				data-tedix-person-browser-action={`select:${tab.key}`}
				onClick={onSelect}
			>
				<PersonBrowserIcon tab={tab} />
				<span className="max-w-32 truncate">{label}</span>
			</Button>
			<Button
				aria-label={`Close ${label}`}
				size="icon-sm"
				variant="ghost"
				data-tedix-person-browser-action={`close:${tab.key}`}
			>
				<X aria-hidden />
			</Button>
		</span>
	);
}

/**
 * Binds Desktop browser tabs to the open chat. Desktop reads the key only
 * from the signed-in OS view, independently of any local socket request.
 */
export function PersonBrowserChat(chat: {
	workspaceId?: string;
	conversationId: string;
	/** Null when the workspace's default tedi answers. */
	tediId: string | null;
}) {
	const open =
		typeof navigator !== "undefined" &&
		navigator.userAgent.includes("TedixDesktop/");
	const read = useQuery({
		...osQuery.machines.browserChat.queryOptions({
			input: chat,
		}),
		enabled: open,
		staleTime: 60_000,
	});
	if (read.data === undefined || !open) return null;
	// Tedix Desktop up to 0.1.142 offers no sharing when the chat has a detail it
	// does not know, so the workspace is named beside it.
	const { workspaceId, ...known } = read.data ?? {};
	return (
		<span
			hidden
			data-tedix-person-browser-chat={
				read.data ? JSON.stringify(known) : "none"
			}
			data-tedix-person-browser-chat-workspace={workspaceId}
		/>
	);
}

/**
 * Tells Tedix Desktop which workspace is open, so a file downloaded in a
 * browser tab can be saved to its Files.
 */
export function PersonBrowserWorkspace({
	workspaceId,
}: {
	workspaceId: string;
}) {
	return <span hidden data-tedix-person-browser-workspace={workspaceId} />;
}

/** An open chat without a tedi to share with, so an earlier share ends. */
export function NoPersonBrowserChat() {
	return <span hidden data-tedix-person-browser-chat="none" />;
}

/** Tedix Desktop lays the page's own window over this element. */
export function PersonBrowserSlot({
	selected,
	cramped,
	canFloat = true,
}: {
	selected: number;
	cramped: boolean;
	canFloat?: boolean;
}) {
	return (
		<div
			role="tabpanel"
			aria-label="Browser"
			className="relative min-h-0 flex-1"
		>
			<div
				className="absolute inset-0"
				data-tedix-person-browser-slot={selected}
			/>
			{cramped ? (
				<div className="absolute inset-0 grid content-center justify-items-center gap-3 overflow-auto p-4 text-center">
					<Text role="caption" tone="secondary">
						There is not enough room to show this page here.{" "}
						{canFloat
							? "Make the window larger, or open the page in its own window."
							: "Make the window larger to see the Tedi’s tab."}
					</Text>
					{canFloat ? (
						<Button
							size="sm"
							variant="secondary"
							data-tedix-person-browser-action={`float:${selected}`}
						>
							Open in separate window
						</Button>
					) : null}
				</div>
			) : null}
		</div>
	);
}
