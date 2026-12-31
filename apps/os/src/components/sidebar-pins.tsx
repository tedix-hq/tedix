import { germanCopy } from "@/shared/os-copy-de";
import {
	AppWindow,
	ChatCircle,
	DotsThree,
	FileText,
	PushPin,
	Robot,
} from "@phosphor-icons/react";
import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { OsUserPreferences } from "@tedix/api-contract/schemas/user-settings";
import { useEffect, useRef, useState } from "react";
import { osApi } from "@/lib/api";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { osQuery } from "@/lib/os-query-options";
import { appListQueryOptions } from "@/lib/query-options/apps";
import { homeConversationsQueryPrefix } from "@/lib/query-options/home";
import { tediRosterQueryOptions } from "@/lib/query-options/tedis";
import { canvasDocKey } from "@/lib/canvas-search";
import {
	workspaceAppSearchQueryOptions,
	commandPaletteOutputLibraryQueryOptions,
} from "@/lib/query-options/workspaces";
import { useOsPreferences } from "@/lib/use-os-preferences";
import {
	conversationListQueryOptions,
	conversationTitle,
	isPinned,
} from "./chat-conversations";
import { changeConversation } from "./chat-sidebar-mutations";
import { Button } from "./kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "./kumo/dropdown-menu";
import { Input } from "./kumo/input";
import { Popover, PopoverContent, PopoverTrigger } from "./kumo/popover";
import {
	SidebarGroup,
	SidebarMenu,
	SidebarMenuButton,
	SidebarMenuItem,
	useSidebar,
} from "./kumo/sidebar";
import { Text } from "./kumo/text";
import { toast } from "./kumo/toast";

type Stored = NonNullable<OsUserPreferences["sidebarPins"]>[number];
type Pin = Stored & { title: string };
const icons = {
	workspaceApp: AppWindow,
	app: AppWindow,
	file: FileText,
	tedi: Robot,
	chat: ChatCircle,
};
const keyOf = (p: Stored) => p.kind + ":" + p.id;

export function orderedPins(saved: Stored[], chats: Pin[]) {
	const active = new Map(chats.map((p) => [keyOf(p), p]));
	const rows = new Map<string, Pin>();
	for (const p of saved) {
		const pin = p.kind === "chat" ? active.get(keyOf(p)) : p;
		if (pin) rows.set(keyOf(pin), pin);
	}
	for (const p of chats) rows.set(keyOf(p), p);
	return [...rows.values()];
}

function PinPicker({
	chats,
	add,
	pinned,
}: {
	chats: Pin[];
	add: (pin: Pin) => void;
	pinned: Set<string>;
}) {
	const [kind, setKind] = useState<Exclude<Pin["kind"], "workspaceApp">>("app");
	const [input, setInput] = useState("");
	const [term, setTerm] = useState("");
	useEffect(() => {
		const timer = setTimeout(() => setTerm(input.trim()), 250);
		return () => clearTimeout(timer);
	}, [input]);
	const apps = useQuery({
		...appListQueryOptions(12, term),
		enabled: kind === "app",
		staleTime: 30000,
	});
	const workspaceApps = useQuery({
		...workspaceAppSearchQueryOptions(term, 12),
		enabled: kind === "app" && !!term && term.split(/\s+/).length <= 12,
		staleTime: 30000,
	});
	const files = useQuery({
		...commandPaletteOutputLibraryQueryOptions(12, term || undefined),
		enabled: kind === "file",
		staleTime: 30000,
	});
	const tedis = useQuery({
		...tediRosterQueryOptions(12, { search: term || undefined }),
		enabled: kind === "tedi",
		staleTime: 30000,
	});
	const source = { app: apps, file: files, tedi: tedis, chat: null }[kind];
	const candidates: (Pin & { detail?: string })[] =
		kind === "chat"
			? chats.filter((p) => p.title.toLowerCase().includes(term.toLowerCase()))
			: kind === "app"
				? [
						...(workspaceApps.data?.items ?? []).map((a) => ({
							kind: "workspaceApp" as const,
							workspaceId: a.workspaceId,
							id: a.id,
							title: a.name + " · " + a.workspaceName,
						})),
						...(apps.data?.data ?? []).map((a) => ({
							kind,
							id: a.id,
							title: a.name,
						})),
					]
				: kind === "file"
					? (files.data?.items ?? []).map(({ output, workspace }) => ({
							kind,
							id: output.id,
							title: output.title,
							detail: workspace?.name,
						}))
					: (tedis.data?.data ?? []).map((t) => ({
							kind,
							id: t.id,
							title: t.displayName || t.name,
						}));
	const choices = candidates.filter((p) => !pinned.has(keyOf(p)));
	return (
		<div className="grid gap-2">
			<Text as="p" role="label">
				{germanCopy("Pin to sidebar", "An Seitenleiste anheften")}
			</Text>
			<div className="flex gap-1">
				{(["app", "file", "chat", "tedi"] as const).map((k) => (
					<Button
						key={k}
						size="sm"
						variant={k === kind ? "secondary" : "ghost"}
						aria-pressed={kind === k}
						onClick={() => setKind(k)}
					>
						{
							{
								app: "Apps",
								file: germanCopy("Files", "Dateien"),
								chat: "Chats",
								tedi: "Tedis",
							}[k]
						}
					</Button>
				))}
			</div>
			<Input
				aria-label="Find an item to pin"
				placeholder={kind === "chat" ? "Filter recent chats…" : "Search…"}
				value={input}
				maxLength={100}
				onChange={(event) => setInput(event.target.value)}
			/>
			<div className="grid max-h-64 overflow-auto">
				{source?.isError && !choices.length ? (
					<Button variant="ghost" onClick={() => void source.refetch()}>
						Couldn’t load items. Retry
					</Button>
				) : source?.isPending ||
				  (kind === "app" && workspaceApps.isFetching && !choices.length) ||
				  term !== input.trim() ? (
					"Loading…"
				) : choices.length ? (
					choices.map(({ detail, ...pin }) => (
						<Button
							key={keyOf(pin)}
							variant="ghost"
							className="w-full min-w-0 justify-start gap-2"
							onClick={() => add(pin)}
						>
							<span className="truncate">{pin.title}</span>
							{detail && (
								<span className="ms-auto max-w-1/2 truncate text-kumo-subtle">
									{detail}
								</span>
							)}
						</Button>
					))
				) : kind === "chat" ? (
					"No matches. You can also pin a chat from its menu."
				) : (
					"No items to pin."
				)}
			</div>
		</div>
	);
}

export function SidebarPins() {
	const { query, save } = useOsPreferences();
	const prefs = query.data?.preferences;
	const client = useQueryClient();
	const navigate = useNavigate();
	const { state } = useSidebar();
	const [open, setOpen] = useState(false);
	const [expanded, setExpanded] = useState(false);
	const dragged = useRef<string | null>(null);
	const recent = useQuery({
		...osQuery.workspaceUnread.recentChats.queryOptions({ input: {} }),
		meta: LIVE_QUERY_META,
		staleTime: 30000,
	});
	const home = useInfiniteQuery({
		...conversationListQueryOptions(undefined, false, undefined, true),
		refetchInterval: false,
		staleTime: 30000,
	});
	const chats = [
		...(recent.data?.chats ?? []).map((c) => ({
			kind: "chat" as const,
			id: tediChatConversationId(c.workspaceId, c.conversationId),
			title: c.title || "New chat",
			pinned: !!c.pinnedAt,
		})),
		...(home.data?.pages.flatMap((page) => page.conversations ?? []) ?? []).map(
			(c) => ({
				kind: "chat" as const,
				id: c.id,
				title: conversationTitle(c),
				pinned: isPinned(c),
			}),
		),
	];
	const rows = orderedPins(
		prefs?.sidebarPins ?? [],
		chats.filter((c) => c.pinned),
	);
	const toggle = useMutation({
		mutationFn: ({
			conversationId,
			pinned,
		}: {
			conversationId: string;
			pinned: boolean;
		}) =>
			changeConversation({ type: "pin", conversationId, pinned }, () =>
				osApi.kernelRuntime.pinConversation({ conversationId, pinned }),
			),
		onSuccess: () =>
			Promise.all([
				client.invalidateQueries({ queryKey: homeConversationsQueryPrefix() }),
				client.invalidateQueries({
					queryKey: osQuery.workspaceUnread.recentChats.key(),
				}),
			]),
		onError: () => toast.error("Couldn’t change the chat pin. Try again."),
	});
	const busy =
		save.isPending ||
		toggle.isPending ||
		!prefs ||
		recent.isPending ||
		home.isPending;
	function persist(next: Pin[]) {
		if (!prefs || busy) return;
		if (next.length > 200) {
			toast.error("Remove a pin before adding another.");
			return;
		}
		save.mutate(
			{
				...prefs,
				sidebarPins: next.map((p) =>
					p.kind === "chat"
						? { kind: p.kind, id: p.id }
						: { ...p, title: p.title.slice(0, 256) },
				),
			},
			{ onError: () => toast.error("Couldn’t save your pins. Try again.") },
		);
	}
	function change(pin: Pin, add: boolean) {
		if (busy) return;
		setOpen(false);
		if (pin.kind === "chat")
			toggle.mutate({ conversationId: pin.id, pinned: add });
		else
			persist(
				add ? [...rows, pin] : rows.filter((p) => keyOf(p) !== keyOf(pin)),
			);
	}
	function move(from: number, to: number) {
		if (from < 0 || to < 0 || to >= rows.length || from === to) return;
		const next = rows.slice();
		next.splice(to, 0, ...next.splice(from, 1));
		persist(next);
	}
	function visit(pin: Pin) {
		const { kind, id } = pin;
		switch (kind) {
			case "chat":
				return navigate({ to: "/chat", search: { conversation: id } });
			case "file":
				return navigate({ to: "/outputs/$outputId", params: { outputId: id } });
			case "workspaceApp":
				return navigate({
					to: "/workspace/$workspaceId",
					params: { workspaceId: pin.workspaceId },
					search: {
						workpiece: canvasDocKey({ type: "gadget", id }),
						pane: "workpiece",
					},
				});
			case "app":
				return navigate({ to: "/apps/$appId", params: { appId: id } });
			case "tedi":
				return navigate({ to: "/team/$tediId", params: { tediId: id } });
		}
	}
	return (
		<SidebarGroup>
			<SidebarMenu
				aria-label={germanCopy("Pinned shortcuts", "Angeheftete Verknüpfungen")}
			>
				<Popover open={open} onOpenChange={setOpen}>
					<PopoverTrigger
						render={
							<SidebarMenuButton
								icon={PushPin}
								tooltip={germanCopy(
									"Pin to sidebar",
									"An Seitenleiste anheften",
								)}
								disabled={busy}
							/>
						}
					>
						{germanCopy("Pin to sidebar", "An Seitenleiste anheften")}
					</PopoverTrigger>
					<PopoverContent className="w-80">
						<PinPicker
							chats={chats}
							pinned={new Set(rows.map(keyOf))}
							add={(pin) => change(pin, true)}
						/>
					</PopoverContent>
				</Popover>
				{rows.slice(0, expanded ? undefined : 5).map((pin, index) => (
					<SidebarMenuItem key={keyOf(pin)}>
						<div
							className="group/pin relative"
							draggable={!busy}
							onDragStart={(e) => {
								dragged.current = keyOf(pin);
								e.dataTransfer.setData("application/x-tedix-pin", keyOf(pin));
								e.dataTransfer.effectAllowed = "move";
							}}
							onDragEnd={() => {
								dragged.current = null;
							}}
							onDragOver={(e) => {
								if (dragged.current) e.preventDefault();
							}}
							onDrop={(e) => {
								if (!dragged.current) return;
								e.preventDefault();
								move(
									rows.findIndex((p) => keyOf(p) === dragged.current),
									index,
								);
								dragged.current = null;
							}}
						>
							<SidebarMenuButton
								icon={icons[pin.kind]}
								tooltip={pin.title}
								className="pe-8"
								onClick={() => void visit(pin)}
							>
								<span className="truncate">{pin.title}</span>
							</SidebarMenuButton>
							{state !== "collapsed" && (
								<DropdownMenu>
									<DropdownMenuTrigger
										render={
											<Button
												disabled={busy}
												size="icon-sm"
												variant="ghost"
												aria-label={`Pin actions for ${pin.title}`}
												className="absolute right-0 top-1/2 -translate-y-1/2 opacity-0 group-hover/pin:opacity-100 group-focus-within/pin:opacity-100 coarse:opacity-100"
											/>
										}
									>
										<DotsThree />
									</DropdownMenuTrigger>
									<DropdownMenuContent>
										<DropdownMenuItem
											disabled={index === 0}
											onClick={() => move(index, index - 1)}
										>
											Move up
										</DropdownMenuItem>
										<DropdownMenuItem
											disabled={index === rows.length - 1}
											onClick={() => move(index, index + 1)}
										>
											Move down
										</DropdownMenuItem>
										<DropdownMenuItem onClick={() => change(pin, false)}>
											Unpin
										</DropdownMenuItem>
									</DropdownMenuContent>
								</DropdownMenu>
							)}
						</div>
					</SidebarMenuItem>
				))}
				{rows.length > 5 && (
					<SidebarMenuButton onClick={() => setExpanded(!expanded)}>
						{expanded ? "Show fewer" : `Show all pins (${rows.length})`}
					</SidebarMenuButton>
				)}
			</SidebarMenu>
		</SidebarGroup>
	);
}
