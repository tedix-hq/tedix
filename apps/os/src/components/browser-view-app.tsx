import { Text } from "@/components/kumo/text";
import type { GuestBrowserView } from "@tedix/api-contract/schemas/tedi-guest-turn";
import {
	ArrowsIn,
	ArrowsOut,
	ArrowSquareOut,
	DotsSixVertical,
	Minus,
	Monitor,
	PictureInPicture,
	SidebarSimple,
} from "@phosphor-icons/react";
import {
	useContext,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
	type PointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { ChatRailContext } from "./chat-reading-context";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import {
	playerFrame,
	dragPlayer,
	type PlayerBox,
	type PlayerDrag,
} from "./browser-player-layout";

export const BROWSER_VIEW_ENTRY = "tedix:app/browser-view";

const corners = {
	northwest: "top-0 left-0 cursor-nwse-resize",
	northeast: "top-0 right-0 cursor-nesw-resize",
	southwest: "bottom-0 left-0 cursor-nesw-resize",
	southeast: "bottom-0 right-0 cursor-nwse-resize",
} as const;

/** The live browser of a chat: docked in the side panel or floating over the thread. */
export function BrowserViewApp({ view }: { view: GuestBrowserView }) {
	const rail = useContext(ChatRailContext);
	const setLive = rail?.setBrowserLive;
	useEffect(() => {
		setLive?.(true);
		return () => setLive?.(false);
	}, [setLive]);
	if (!rail?.browserTarget)
		return (
			<FloatingBrowser
				view={view}
				onDock={rail ? () => rail.dockBrowser(true) : undefined}
			/>
		);
	return (
		<>
			{rail.browserHidden ? (
				<ShowBrowserButton onClick={() => rail.dockBrowser(true)} />
			) : null}
			{createPortal(
				<section aria-label="Live browser" className="flex h-full flex-col">
					<div className="flex h-9 shrink-0 items-center gap-1 px-2">
						<span className="size-2 shrink-0 rounded-full bg-kumo-success" />
						<Text
							as="span"
							role="caption"
							className="min-w-0 flex-1 truncate"
							title={view.host}
						>
							{view.host}
						</Text>
						<Button
							size="xs"
							variant="ghost"
							aria-label="Float browser over chat"
							title="Float browser over chat"
							onClick={() => rail.dockBrowser(false)}
						>
							<PictureInPicture size={16} />
						</Button>
					</div>
					<iframe
						className="block min-h-0 w-full flex-1 border-0"
						src={view.url}
						title={`Live browser view of ${view.host}`}
						referrerPolicy="no-referrer"
						sandbox="allow-scripts allow-same-origin"
					/>
				</section>,
				rail.browserTarget,
			)}
		</>
	);
}

function ShowBrowserButton({ onClick }: { onClick: () => void }) {
	return (
		<Button
			className="pointer-events-auto absolute right-3 bottom-3 z-20"
			size="sm"
			variant="secondary"
			onClick={onClick}
		>
			<Monitor size={16} />
			Show browser
		</Button>
	);
}

function FloatingBrowser({
	view,
	onDock,
}: {
	view: GuestBrowserView;
	onDock?: () => void;
}) {
	const area = useRef<HTMLDivElement>(null);
	const gesture = useRef<PlayerDrag | null>(null);
	const [mode, setMode] = useState<"floating" | "expanded" | "hidden">(
		"floating",
	);
	const [saved, setSaved] = useState<PlayerBox | null>(null);
	const [container, setContainer] = useState({ width: 0, height: 0 });
	useLayoutEffect(() => {
		const node = area.current!;
		const measure = () =>
			setContainer({ width: node.clientWidth, height: node.clientHeight });
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(node);
		return () => observer.disconnect();
	}, []);
	const frame = playerFrame(container, saved);
	const expanded = mode === "expanded";
	function start(e: PointerEvent, direction: PlayerDrag["corner"]) {
		if (mode !== "floating" || e.button !== 0 || !e.isPrimary) return;
		e.currentTarget.setPointerCapture(e.pointerId);
		gesture.current = {
			origin: frame,
			corner: direction,
			id: e.pointerId,
			x: e.clientX,
			y: e.clientY,
		};
	}
	function move(e: PointerEvent) {
		const drag = gesture.current;
		if (!drag || drag.id !== e.pointerId || !(e.buttons & 1)) return;
		setSaved(
			dragPlayer(container, drag, e.clientX - drag.x, e.clientY - drag.y),
		);
	}
	const toggle = () => setMode(expanded ? "floating" : "expanded");
	return (
		<div
			ref={area}
			className="pointer-events-none absolute inset-0 z-20 overflow-hidden"
		>
			{mode === "hidden" ? (
				<ShowBrowserButton onClick={() => setMode("floating")} />
			) : null}
			<section
				aria-label="Live browser"
				hidden={mode === "hidden"}
				className="pointer-events-auto absolute overflow-hidden rounded-xl border border-kumo-line bg-kumo-base shadow-tedix-raised"
				style={
					expanded
						? { inset: 4 }
						: {
								left: frame.left,
								top: frame.top,
								width: frame.width,
								height: frame.height,
							}
				}
				onPointerMove={move}
				onLostPointerCapture={() => {
					gesture.current = null;
				}}
				onKeyDown={(e) => {
					if (e.key === "Escape" && expanded) {
						e.stopPropagation();
						setMode("floating");
					}
				}}
			>
				<div className="flex h-9 items-center gap-1 px-2">
					<div
						className="flex min-w-0 flex-1 touch-none items-center gap-1 select-none"
						style={{ cursor: expanded ? "default" : "move" }}
						onPointerDown={(e) => start(e, null)}
						onDoubleClick={toggle}
					>
						{!expanded ? (
							<DotsSixVertical className="shrink-0" size={16} />
						) : null}
						<span className="size-2 shrink-0 rounded-full bg-kumo-success" />
						<Text
							as="span"
							role="caption"
							className="truncate"
							title={view.host}
						>
							{view.host}
						</Text>
					</div>
					<Link
						href={view.url}
						target="_blank"
						rel="noopener noreferrer"
						aria-label="Open live view"
						title="Open live view"
					>
						<ArrowSquareOut size={16} />
					</Link>
					{onDock ? (
						<Button
							size="xs"
							variant="ghost"
							aria-label="Open browser in side panel"
							title="Open browser in side panel"
							onClick={onDock}
						>
							<SidebarSimple size={16} />
						</Button>
					) : null}
					<Button
						size="xs"
						variant="ghost"
						aria-label={
							expanded ? "Restore floating browser" : "Expand browser"
						}
						onClick={toggle}
					>
						{expanded ? <ArrowsIn size={16} /> : <ArrowsOut size={16} />}
					</Button>
					<Button
						size="xs"
						variant="ghost"
						aria-label="Minimize browser"
						onClick={() => setMode("hidden")}
					>
						<Minus size={16} />
					</Button>
				</div>
				<iframe
					className="block h-[calc(100%-2.25rem)] w-full border-0"
					src={view.url}
					title={`Live browser view of ${view.host}`}
					referrerPolicy="no-referrer"
					sandbox="allow-scripts allow-same-origin"
				/>
				{!expanded
					? (Object.keys(corners) as Array<keyof typeof corners>).map(
							(direction) => (
								<div
									key={direction}
									className={`absolute size-3 touch-none ${corners[direction]}`}
									onPointerDown={(e) => start(e, direction)}
								/>
							),
						)
					: null}
			</section>
		</div>
	);
}
