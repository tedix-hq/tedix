import {
	CaretDown,
	CaretUp,
	ChatCircleDots,
	DotsThree,
	Info,
	MagnifyingGlass,
	SidebarSimple,
	X,
} from "@phosphor-icons/react";
import {
	createContext,
	type ReactNode,
	type RefObject,
	useContext,
	useEffect,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuRadioItemIndicator,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Input } from "@/components/kumo/input";
import { Text } from "@/components/kumo/text";
import {
	Sheet,
	SheetContent,
	SheetHeader,
	SheetTitle,
} from "@/components/kumo/sheet";
import { isImeComposing } from "@/lib/keyboard";
import { useMediaQuery } from "@/lib/use-media-query";
import { isImeComposingKey } from "@tedix/chat-transport/composer-semantics";

const WIDTH_KEY = "tedix-chat-reading-width";
const DETAILS_KEY = "tedix-chat-details-open";
const DETAILS_DESKTOP = "(min-width: 960px)";

const ChatReadingContext = createContext<{
	findOpen: boolean;
	setFindOpen: (open: boolean) => void;
	wide: boolean;
	setWide: (wide: boolean) => void;
	desktopSidebarOpen: boolean;
	detailsOpen: boolean;
	setDetailsOpen: (open: boolean) => void;
	detailsTarget: HTMLDivElement | null;
	detailsTrigger: RefObject<HTMLButtonElement | null>;
	onResumeSideChat?: () => void;
} | null>(null);

export function ChatReadingLayout({
	children,
	desktopSidebarOpen,
	onResumeSideChat,
}: {
	children: ReactNode;
	desktopSidebarOpen: boolean;
	onResumeSideChat?: () => void;
}) {
	const [findOpen, setFindOpen] = useState(false);
	const [detailsTarget, setDetailsTarget] = useState<HTMLDivElement | null>(
		null,
	);
	const [mobileDetails, setMobileDetails] = useState(false);
	const detailsDesktop = useMediaQuery(DETAILS_DESKTOP);
	const detailsTrigger = useRef<HTMLButtonElement>(null);
	const [desktopDetails, setDesktopDetails] = useState(() => {
		try {
			return localStorage.getItem(DETAILS_KEY) === "open";
		} catch {
			return false;
		}
	});
	const [wide, setWide] = useState(() => {
		try {
			return localStorage.getItem(WIDTH_KEY) === "wide";
		} catch {
			return false;
		}
	});
	const frame = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			const root = frame.current;
			if (
				!root?.getClientRects().length ||
				!root.querySelector("[data-chat-find-trigger]") ||
				document.querySelector(
					'[role="dialog"][aria-modal="true"], [role="alertdialog"]',
				) ||
				event.defaultPrevented ||
				isImeComposingKey(event) ||
				!(event.metaKey || event.ctrlKey) ||
				event.altKey ||
				event.shiftKey ||
				event.key.toLowerCase() !== "f"
			)
				return;
			event.preventDefault();
			setFindOpen(true);
			root.querySelector<HTMLInputElement>("[data-chat-find-input]")?.focus();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, []);
	return (
		<ChatReadingContext.Provider
			value={{
				findOpen,
				setFindOpen,
				wide,
				setWide: (next) => {
					setWide(next);
					try {
						localStorage.setItem(WIDTH_KEY, next ? "wide" : "standard");
					} catch {
						// The current page still respects the choice.
					}
				},
				desktopSidebarOpen,
				detailsOpen: detailsDesktop ? desktopDetails : mobileDetails,
				setDetailsOpen: (open) => {
					if (!detailsDesktop) {
						setMobileDetails(open);
						return;
					}
					setDesktopDetails(open);
					try {
						localStorage.setItem(DETAILS_KEY, open ? "open" : "closed");
					} catch {
						// The current page still respects the choice.
					}
				},
				detailsTarget,
				detailsTrigger,
				onResumeSideChat,
			}}
		>
			<div className="flex min-h-0 min-w-0 flex-1">
				<div
					ref={frame}
					data-chat-width={wide ? "wide" : "standard"}
					className="flex min-h-0 min-w-0 flex-1 flex-col"
				>
					{children}
				</div>
				<div ref={setDetailsTarget} className="contents" />
			</div>
		</ChatReadingContext.Provider>
	);
}

export function ChatSidebarToggle({ onClick }: { onClick: () => void }) {
	const reading = useContext(ChatReadingContext);
	const desktop = useMediaQuery("(min-width: 768px)");
	if (!reading) return null;
	return (
		<Button
			aria-controls="chat-conversation-directory"
			aria-expanded={desktop && reading.desktopSidebarOpen}
			aria-label="Toggle conversation list"
			onClick={onClick}
			size="icon-sm"
			variant="ghost"
		>
			<SidebarSimple aria-hidden />
		</Button>
	);
}

export function ChatFindButton() {
	const reading = useContext(ChatReadingContext);
	if (!reading) return null;
	return (
		<Button
			aria-label="Find in conversation"
			aria-expanded={reading.findOpen}
			data-chat-find-trigger
			onClick={() => reading.setFindOpen(!reading.findOpen)}
			size="icon-sm"
			variant="ghost"
		>
			<MagnifyingGlass aria-hidden />
		</Button>
	);
}

export function ChatDetailsButton() {
	const reading = useContext(ChatReadingContext);
	if (!reading) return null;
	return (
		<Button
			ref={reading.detailsTrigger}
			aria-controls="chat-details-panel"
			aria-expanded={reading.detailsOpen}
			aria-label="Chat details"
			onClick={() => reading.setDetailsOpen(!reading.detailsOpen)}
			size="icon-sm"
			variant="ghost"
		>
			<Info aria-hidden />
		</Button>
	);
}

export type StartSideChat = (
	text: string,
	appendToParent: (text: string) => boolean,
) => void;

export function StartSideChatButton({ onClick }: { onClick: () => void }) {
	return (
		<Button
			onClick={onClick}
			size="xs"
			variant="ghost"
			icon={<ChatCircleDots aria-hidden />}
		>
			Start side chat
		</Button>
	);
}

export function ChatDetails({ children }: { children: ReactNode }) {
	const reading = useContext(ChatReadingContext);
	const desktop = useMediaQuery(DETAILS_DESKTOP);
	if (!reading) return null;
	const close = () => reading.setDetailsOpen(false);
	if (desktop) {
		if (!reading.detailsTarget || !reading.detailsOpen) return null;
		return createPortal(
			<aside
				id="chat-details-panel"
				aria-label="Chat details"
				className="w-72 shrink-0 overflow-y-auto border-kumo-line border-s px-4 pb-4"
			>
				<div className="sticky top-0 z-10 flex items-center justify-between gap-2 bg-kumo-base py-2">
					<Text as="h2" role="section">
						Chat details
					</Text>
					<Button
						aria-label="Close chat details"
						onClick={() => {
							close();
							reading.detailsTrigger.current?.focus();
						}}
						size="icon-sm"
						variant="ghost"
					>
						<X aria-hidden />
					</Button>
				</div>
				<div className="grid gap-4">{children}</div>
			</aside>,
			reading.detailsTarget,
		);
	}
	return (
		<Sheet
			side="bottom"
			open={reading.detailsOpen}
			onOpenChange={reading.setDetailsOpen}
		>
			<SheetContent
				id="chat-details-panel"
				finalFocus={() => reading.detailsTrigger.current}
			>
				<SheetHeader>
					<SheetTitle>Chat details</SheetTitle>
				</SheetHeader>
				<div className="grid gap-4 p-4">{children}</div>
			</SheetContent>
		</Sheet>
	);
}

export function ChatDetailsSection({
	title,
	empty,
	children,
}: {
	title: string;
	empty: string;
	children?: ReactNode;
}) {
	return (
		<section className="grid min-w-0 gap-1">
			<Text as="h3" role="label">
				{title}
			</Text>
			{children ?? (
				<Text role="caption" tone="secondary">
					{empty}
				</Text>
			)}
		</section>
	);
}

export function ChatActionsMenu({ children }: { children?: ReactNode }) {
	const reading = useContext(ChatReadingContext);
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						aria-label="Conversation actions"
						size="icon-sm"
						variant="ghost"
					/>
				}
			>
				<DotsThree aria-hidden />
			</DropdownMenuTrigger>
			<DropdownMenuContent>
				{reading ? (
					<>
						<DropdownMenuRadioGroup
							value={reading.wide ? "wide" : "standard"}
							onValueChange={(value) => reading.setWide(value === "wide")}
						>
							<DropdownMenuRadioItem value="standard">
								<DropdownMenuRadioItemIndicator />
								Standard reading width
							</DropdownMenuRadioItem>
							<DropdownMenuRadioItem value="wide">
								<DropdownMenuRadioItemIndicator />
								Wide reading width
							</DropdownMenuRadioItem>
						</DropdownMenuRadioGroup>
						{reading.onResumeSideChat ? (
							<DropdownMenuItem onClick={reading.onResumeSideChat}>
								Resume side chat
							</DropdownMenuItem>
						) : null}
						{children ? <DropdownMenuSeparator /> : null}
					</>
				) : null}
				{children}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

export type ChatFindEntry = { id: string; prompt?: string; reply?: string };

export function useChatReadingMode() {
	return useContext(ChatReadingContext) !== null;
}

export function ChatReplyDisclosure({
	folded,
	onToggle,
}: {
	folded: boolean;
	onToggle: () => void;
}) {
	return (
		<Button
			aria-expanded={!folded}
			onClick={onToggle}
			size="xs"
			variant="ghost"
		>
			{folded ? "Expand reply" : "Fold reply"}
		</Button>
	);
}

export function ChatFindBar(props: {
	entries: ChatFindEntry[];
	scroller: RefObject<HTMLDivElement | null>;
	onJump?: (id: string) => void;
}) {
	const reading = useContext(ChatReadingContext);
	if (!reading?.findOpen) return null;
	return <OpenChatFind {...props} onClose={() => reading.setFindOpen(false)} />;
}

function OpenChatFind({
	entries,
	scroller,
	onJump,
	onClose,
}: {
	entries: ChatFindEntry[];
	scroller: RefObject<HTMLDivElement | null>;
	onJump?: (id: string) => void;
	onClose: () => void;
}) {
	const [query, setQuery] = useState("");
	const [currentId, setCurrentId] = useState<string>();
	const input = useRef<HTMLInputElement>(null);
	const jumpFrame = useRef<number | undefined>(undefined);
	const needle = query.trim().toLowerCase();
	const matches = entries.filter(({ prompt, reply }) =>
		needle
			? [prompt, reply].some((text) => text?.toLowerCase().includes(needle))
			: Boolean(prompt?.trim()),
	);
	const index = matches.findIndex(({ id }) => id === currentId);
	useEffect(() => input.current?.focus(), []);
	const close = () => {
		input.current
			?.closest("[data-chat-width]")
			?.querySelector<HTMLButtonElement>("[data-chat-find-trigger]")
			?.focus();
		onClose();
	};
	const move = (offset: number) => {
		if (!matches.length) return;
		const next =
			index === -1
				? offset === 1
					? 0
					: matches.length - 1
				: (index + offset + matches.length) % matches.length;
		const { id } = matches[next]!;
		onJump?.(id);
		setCurrentId(id);
		if (jumpFrame.current !== undefined)
			cancelAnimationFrame(jumpFrame.current);
		jumpFrame.current = requestAnimationFrame(() => {
			const root = scroller.current;
			if (!root) return;
			const target = Array.from(
				root.querySelectorAll<HTMLElement>("[data-chat-find-id]"),
			).find((node) => node.dataset.chatFindId === id);
			if (!target) return;
			root
				.querySelector("[data-chat-find-current]")
				?.removeAttribute("data-chat-find-current");
			target.setAttribute("data-chat-find-current", "");
			root.scrollTop +=
				target.getBoundingClientRect().top - root.getBoundingClientRect().top;
		});
	};
	useEffect(() => {
		const root = scroller.current;
		return () => {
			if (jumpFrame.current !== undefined)
				cancelAnimationFrame(jumpFrame.current);
			root
				?.querySelector("[data-chat-find-current]")
				?.removeAttribute("data-chat-find-current");
		};
	}, [scroller, query]);
	return (
		<div className="flex shrink-0 items-center gap-1 border-kumo-line border-b px-2 py-1">
			<Input
				ref={input}
				data-chat-find-input
				aria-label="Find in loaded messages"
				placeholder="Find in loaded messages"
				type="search"
				onChange={(event) => {
					setQuery(event.target.value);
					setCurrentId(undefined);
				}}
				onKeyDown={(event) => {
					if (isImeComposing(event)) return;
					if (event.key === "Enter") {
						event.preventDefault();
						move(event.shiftKey ? -1 : 1);
					} else if (event.key === "Escape") {
						event.preventDefault();
						close();
					}
				}}
				value={query}
			/>
			<Text
				as="span"
				role="caption"
				tone="secondary"
				className="shrink-0"
				aria-live="polite"
			>
				{index >= 0
					? `${index + 1} / ${matches.length}`
					: `${matches.length} ${needle ? "matches" : "prompts"}`}
			</Text>
			<Button
				aria-label={needle ? "Previous match" : "Previous prompt"}
				disabled={!matches.length}
				onClick={() => move(-1)}
				size="icon-sm"
				variant="ghost"
			>
				<CaretUp aria-hidden />
			</Button>
			<Button
				aria-label={needle ? "Next match" : "Next prompt"}
				disabled={!matches.length}
				onClick={() => move(1)}
				size="icon-sm"
				variant="ghost"
			>
				<CaretDown aria-hidden />
			</Button>
			<Button
				aria-label="Close find"
				onClick={close}
				size="icon-sm"
				variant="ghost"
			>
				<X aria-hidden />
			</Button>
		</div>
	);
}
