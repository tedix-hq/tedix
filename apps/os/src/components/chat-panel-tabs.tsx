import {
	ArrowSquareOut,
	DeviceMobile,
	FileText,
	GitDiff,
	Robot,
	TerminalWindow,
	X,
} from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { MACHINE_VIEW_ENTRY } from "@tedix/api-contract/schemas/app-entries";
import { lazy, Suspense, useState } from "react";
import { AgentRunCard } from "@/components/agent-run-card";
import { ChatAgentRunRow } from "@/components/chat-agent-run-row";
import { LoadError } from "@/components/kumo/alert";
import { buttonVariants } from "@/components/kumo/button";
import {
	DropdownMenuLinkItem,
	DropdownMenuSeparator,
} from "@/components/kumo/dropdown-menu";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { workItemAttemptsQueryOptions } from "@/lib/query-options/work";
import { germanCopy } from "@/shared/os-copy-de";
import {
	type ChatPanel,
	ChatPanelContext,
	type ChatPanelItems,
	type ChatPanelTab,
	type SavedChatPanelTab,
	chatPanelTabHref,
	openInPanel,
	useChatPanel,
} from "./chat-panel-context";
import { PanelTab } from "./side-panel-tabs";
import { useChatFileTitle } from "./use-chat-file-title";

// The code editor and the file views are large. A chat opens without them.
const SavedFileView = lazy(() =>
	import("@/components/saved-file-view").then((module) => ({
		default: module.SavedFileView,
	})),
);
const WorkRepositoryReview = lazy(() =>
	import("@/components/work-repository-review").then((module) => ({
		default: module.WorkRepositoryReview,
	})),
);
const WorkspaceAppRenderer = lazy(() =>
	import("./workspace-app-renderer").then((module) => ({
		default: module.WorkspaceAppRenderer,
	})),
);

const KEY = "tedix-chat-panel-tabs:";
/** The newest runs and files the plus menu lists. */
const MENU_LIMIT = 8;

type Saved = { tabs: ChatPanelTab[]; active: string | null };
const EMPTY: Saved = { tabs: [], active: null };

export function chatPanelTabKey(tab: ChatPanelTab) {
	return `${tab.kind}:${tab.id}`;
}

function read(chat: string | null): Saved {
	if (!chat) return EMPTY;
	try {
		const saved = JSON.parse(localStorage.getItem(KEY + chat) ?? "null");
		const tabs = (Array.isArray(saved?.tabs) ? saved.tabs : []).filter(
			(tab: Partial<ChatPanelTab> | null) =>
				(tab?.kind === "run" ||
					tab?.kind === "changes" ||
					tab?.kind === "file" ||
					(tab?.kind === "subagents" && tab.id === "subagents")) &&
				typeof tab.id === "string" &&
				typeof tab.title === "string",
		) as ChatPanelTab[];
		return {
			tabs,
			active: typeof saved?.active === "string" ? saved.active : null,
		};
	} catch {
		return EMPTY;
	}
}

function write(chat: string, saved: Saved) {
	try {
		const tabs = saved.tabs.filter(
			(tab) => tab.kind !== "terminal" && tab.kind !== "device",
		);
		if (tabs.length)
			localStorage.setItem(
				KEY + chat,
				JSON.stringify({
					tabs,
					active: tabs.some((tab) => chatPanelTabKey(tab) === saved.active)
						? saved.active
						: null,
				}),
			);
		else localStorage.removeItem(KEY + chat);
	} catch {
		// The current page still shows the tabs.
	}
}

/** The run, file and changes tabs of one chat, kept across reloads. */
export function useChatPanelTabs(chat: string | null) {
	const [state, setState] = useState(() => ({ chat, ...read(chat) }));
	const current = state.chat === chat ? state : { chat, ...read(chat) };
	if (current !== state) setState(current);
	const change = (next: (saved: Saved) => Saved) => {
		if (!chat) return;
		setState((previous) => {
			const from = previous.chat === chat ? previous : { chat, ...read(chat) };
			const saved = next(from);
			if (saved === from) return previous;
			write(chat, { tabs: saved.tabs, active: saved.active });
			return { chat, tabs: saved.tabs, active: saved.active };
		});
	};
	const active = current.tabs.find(
		(tab) => chatPanelTabKey(tab) === current.active,
	);
	return {
		tabs: current.tabs,
		/** The tab in front of the browser and side chats, if any. */
		active,
		open: (tab: ChatPanelTab) => {
			const key = chatPanelTabKey(tab);
			change((saved) => ({
				tabs: saved.tabs.some((item) => chatPanelTabKey(item) === key)
					? saved.tabs
					: [...saved.tabs, tab],
				active: key,
			}));
		},
		select: (key: string | null) => {
			change((saved) =>
				saved.active === key ? saved : { ...saved, active: key },
			);
		},
		close: (key: string) => {
			change((saved) => {
				const index = saved.tabs.findIndex(
					(tab) => chatPanelTabKey(tab) === key,
				);
				const tabs = saved.tabs.filter((tab) => chatPanelTabKey(tab) !== key);
				const neighbour = tabs[Math.min(index, tabs.length - 1)];
				return {
					tabs,
					active:
						saved.active !== key
							? saved.active
							: neighbour
								? chatPanelTabKey(neighbour)
								: null,
				};
			});
		},
	};
}

const TAB_ICON = {
	run: Robot,
	subagents: Robot,
	changes: GitDiff,
	file: FileText,
	terminal: TerminalWindow,
	device: DeviceMobile,
};

function tabLabel(tab: ChatPanelTab, title: string) {
	if (tab.kind === "terminal") return `Terminal: ${title}`;
	if (tab.kind === "device")
		return `${germanCopy("Device", "Gerät")}: ${title}`;
	if (tab.kind === "changes")
		return `${germanCopy("Changes", "Änderungen")}: ${title}`;
	if (tab.kind === "subagents") return germanCopy("Subagents", "Unteragenten");
	return title;
}

export function ChatPanelTabButton({
	tab,
	active,
	onSelect,
	onClose,
}: {
	tab: ChatPanelTab;
	active: boolean;
	onSelect: () => void;
	onClose: () => void;
}) {
	const label = tabLabel(tab, useChatFileTitle(tab));
	const Icon = TAB_ICON[tab.kind];
	return (
		<PanelTab
			active={active}
			icon={<Icon aria-hidden />}
			iconOnly={false}
			label={label}
			closeLabel={germanCopy(`Close ${label}`, `${label} schließen`)}
			closeIcon={<X aria-hidden />}
			onSelect={onSelect}
			onClose={onClose}
		/>
	);
}

/** The plus menu's entries for the runs and files of this chat. */
export function ChatPanelMenuItems({
	panel,
	items,
}: {
	panel: ChatPanel;
	items: ChatPanelItems;
}) {
	const runs = items.runs.slice(-MENU_LIMIT).reverse();
	const files = items.files.slice(-MENU_LIMIT).reverse();
	if (!runs.length && !files.length) return null;
	return (
		<>
			<DropdownMenuSeparator />
			{runs.map((run) => (
				<RunMenuItems key={run.workItemId} panel={panel} run={run} />
			))}
			{files.map((file) => (
				<MenuLink key={file.id} panel={panel} tab={{ kind: "file", ...file }} />
			))}
		</>
	);
}

function MenuLink({
	panel,
	tab,
}: {
	panel: ChatPanel;
	tab: SavedChatPanelTab;
}) {
	const title = useChatFileTitle(tab);
	const Icon = TAB_ICON[tab.kind];
	return (
		<DropdownMenuLinkItem
			closeOnClick
			render={
				<a href={chatPanelTabHref(tab)} onClick={openInPanel(panel, tab)} />
			}
		>
			<Icon aria-hidden />
			{tabLabel(tab, title)}
		</DropdownMenuLinkItem>
	);
}

function RunMenuItems({
	panel,
	run,
}: {
	panel: ChatPanel;
	run: ChatPanelItems["runs"][number];
}) {
	const title = run.title || germanCopy("Agent run", "Agentenlauf");
	const attempts = useQuery(workItemAttemptsQueryOptions(run.workItemId));
	const coding = attempts.data?.data.some((row) => row.metadata?.repository);
	return (
		<>
			<MenuLink
				panel={panel}
				tab={{
					kind: "run",
					id: run.workItemId,
					title,
					executor: run.executor,
				}}
			/>
			{coding ? (
				<MenuLink
					panel={panel}
					tab={{ kind: "changes", id: run.workItemId, title }}
				/>
			) : null}
		</>
	);
}

/** What the shown tab holds: the same views their full pages use. */
export function ChatPanelTabBody({
	tab,
	items,
}: {
	tab: ChatPanelTab;
	items?: ChatPanelItems;
}) {
	const panel = useChatPanel();
	if (tab.kind === "subagents") {
		const label = tabLabel(tab, tab.title);
		const runs = items?.runs.filter((run) => run.delegated).reverse() ?? [];
		return (
			<div
				role="tabpanel"
				aria-label={label}
				className="min-h-0 flex-1 overflow-auto p-3"
			>
				{runs.length ? (
					<ul aria-label={label} className="m-0 list-none p-0">
						{runs.map((run) => (
							<ChatAgentRunRow key={run.workItemId} agentRun={run} />
						))}
					</ul>
				) : (
					<Text role="caption" tone="secondary">
						{germanCopy(
							"No subagents in this chat.",
							"Keine Unteragenten in diesem Chat.",
						)}
					</Text>
				)}
			</div>
		);
	}
	if (tab.kind === "terminal" || tab.kind === "device")
		return (
			<div
				role="tabpanel"
				aria-label={tabLabel(tab, tab.title)}
				className="p-3"
			>
				<Suspense fallback={<LoadingArea className="h-40" />}>
					<WorkspaceAppRenderer
						manifest={{
							entry: MACHINE_VIEW_ENTRY,
							capabilities: [],
							config: { view: tab.kind, deviceId: tab.id },
						}}
					/>
				</Suspense>
			</div>
		);
	return (
		<ChatPanelContext.Provider value={tab.kind === "run" ? panel : null}>
			<div
				role="tabpanel"
				aria-label={tabLabel(tab, tab.title)}
				className="min-h-0 flex-1 overflow-auto p-3"
			>
				<div className="mb-2 flex justify-end">
					<Link
						href={chatPanelTabHref(tab)}
						className={buttonVariants({ variant: "ghost", size: "sm" })}
					>
						<ArrowSquareOut aria-hidden />
						{germanCopy("Open page", "Seite öffnen")}
					</Link>
				</div>
				{tab.kind === "run" ? (
					<ul className="m-0 list-none p-0">
						<AgentRunCard
							key={tab.id}
							inPanel
							agentRun={{
								workItemId: tab.id,
								title: tab.title,
								executor: tab.executor,
							}}
						/>
					</ul>
				) : (
					<Suspense fallback={<LoadingArea className="h-60" />}>
						{tab.kind === "changes" ? (
							<ChangesTab key={tab.id} workItemId={tab.id} />
						) : (
							<SavedFileView key={tab.id} outputId={tab.id} />
						)}
					</Suspense>
				)}
			</div>
		</ChatPanelContext.Provider>
	);
}

function ChangesTab({ workItemId }: { workItemId: string }) {
	const attempts = useQuery(workItemAttemptsQueryOptions(workItemId));
	if (attempts.isPending)
		return (
			<LoadingArea
				className="h-40"
				label={germanCopy("Loading changes", "Änderungen werden geladen")}
			/>
		);
	if (attempts.isError)
		return (
			<LoadError
				title={germanCopy(
					"The changes could not be loaded",
					"Die Änderungen konnten nicht geladen werden",
				)}
				help={germanCopy(
					"Try again in a moment.",
					"Versuche es gleich noch einmal.",
				)}
				error={attempts.error}
				onRetry={() => void attempts.refetch()}
				retrying={attempts.isFetching}
			/>
		);
	const attempt = attempts.data.data.find((row) => row.metadata?.repository);
	if (!attempt)
		return (
			<Text role="caption" tone="secondary">
				{germanCopy(
					"This run has no repository changes.",
					"Dieser Lauf hat keine Änderungen am Repository.",
				)}
			</Text>
		);
	return (
		<WorkRepositoryReview
			key={attempt.id}
			workItemId={workItemId}
			attempt={attempt}
			initialOpen
		/>
	);
}
