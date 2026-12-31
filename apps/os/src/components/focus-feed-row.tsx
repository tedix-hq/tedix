import { useEffect, useRef } from "react";
import { Bell, EyeSlash, PushPin, ThumbsDown } from "@phosphor-icons/react";
import type { ActivityFeedItem } from "@tedix/api-contract/schemas/os-activity-feed";
import type { LearningInteractionEvent } from "@tedix/api-contract/schemas/learning-feedback";
import type {
	FocusItem,
	FocusSignal,
} from "@tedix/api-contract/utils/focus-feed";
import { FeedCard } from "./focus-feed-card";
import { germanCopy } from "@/shared/os-copy-de";

export function FocusRow({
	item,
	actor,
	project,
	busy,
	onReact,
	onWork,
	signal,
	budgeted,
	session,
	events,
	enabled,
	ignoredAfterMs,
}: {
	item: FocusItem;
	actor: string;
	project?: string;
	busy: boolean;
	onReact: Parameters<typeof FeedCard>[0]["onReact"];
	onWork: Parameters<typeof FeedCard>[0]["onWork"];
	signal: (
		item: ActivityFeedItem,
		reaction: FocusSignal,
		extra?: Record<string, string | number | boolean | null>,
		observed?: boolean,
	) => Promise<boolean>;
	budgeted: boolean;
	session: { id: string; openedAt: number };
	events: LearningInteractionEvent[];
	enabled: boolean;
	ignoredAfterMs: number;
}) {
	const root = useRef<HTMLLIElement>(null);
	const report = useRef(signal);
	report.current = signal;
	const context = useRef({ events, budgeted });
	context.current = { events, budgeted };
	const initialAbove = useRef(false);
	const engaged = useRef(false);
	useEffect(() => {
		const node = root.current;
		if (!enabled || !node || typeof IntersectionObserver === "undefined")
			return;
		const box = node.getBoundingClientRect();
		initialAbove.current =
			context.current.budgeted &&
			box.top >= 0 &&
			box.bottom <= window.innerHeight;
		let start = 0;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let recorded = false;
		const observer = new IntersectionObserver(
			([entry]) => {
				if (entry?.isIntersecting && document.visibilityState === "visible") {
					start = Date.now();
					if (!recorded) {
						recorded = true;
						void report.current(
							item,
							"impression",
							{
								aboveFold: initialAbove.current,
								budgeted: context.current.budgeted,
							},
							true,
						);
						const previous = context.current.events.filter(
							(e) =>
								e.targetId === item.id &&
								e.metadata?.reaction === "impression" &&
								e.metadata?.sessionId !== session.id,
						);
						const opened = context.current.events.some(
							(e) => e.targetId === item.id && e.metadata?.reaction === "open",
						);
						if (previous.length >= 1 && !opened)
							timer = setTimeout(() => {
								if (!engaged.current && document.visibilityState === "visible")
									void report.current(item, "ignored_twice", {}, true);
							}, ignoredAfterMs);
					}
				} else if (start) {
					const elapsed = Date.now() - start;
					start = 0;
					clearTimeout(timer);
					if (elapsed >= 1000)
						void report.current(item, "dwell", { elapsedMs: elapsed }, true);
				}
			},
			{ threshold: 0.5 },
		);
		observer.observe(node);
		return () => {
			observer.disconnect();
			clearTimeout(timer);
			if (start && Date.now() - start >= 1000)
				void report.current(
					item,
					"dwell",
					{ elapsedMs: Date.now() - start },
					true,
				);
		};
	}, [item.id, session.id, enabled, ignoredAfterMs]);
	function open() {
		engaged.current = true;
		void signal(item, "open", {
			aboveFold: initialAbove.current,
			elapsedMs: Date.now() - session.openedAt,
			needsAction: item.needsAction,
		});
		if (item.needsAction) {
			try {
				sessionStorage.setItem(
					"tedix-focus-origin",
					JSON.stringify({
						sessionId: session.id,
						openedAt: session.openedAt,
						itemId: item.id,
						source: item.source,
						workItemId: item.workItemId,
						at: Date.now(),
					}),
				);
			} catch {
				// The link still works without the focus origin.
			}
		}
	}
	const rowActions = [
		{ label: germanCopy("Pin", "Anheften"), reaction: "pin", Icon: PushPin },
		{
			label: germanCopy("Not important", "Nicht wichtig"),
			reaction: "not_important",
			Icon: ThumbsDown,
		},
		{
			label: germanCopy("Hide", "Ausblenden"),
			reaction: "hide",
			Icon: EyeSlash,
		},
		{
			label: germanCopy("Tell me earlier", "Früher Bescheid sagen"),
			reaction: "tell_me_earlier",
			Icon: Bell,
		},
	] as const;
	function react(reaction: FocusSignal) {
		engaged.current = true;
		void signal(item, reaction);
	}
	const actions = rowActions.map(({ label, reaction, Icon }) => ({
		label,
		Icon,
		onClick: () => react(reaction),
	}));

	return (
		<li
			ref={root}
			tabIndex={-1}
			data-focus-row={item.id}
			className="focus-row"
			onClickCapture={(e) => {
				if (e.target instanceof Element && e.target.closest("a")) open();
			}}
		>
			<FeedCard
				item={item}
				actor={actor}
				project={project}
				busy={busy}
				onReact={onReact}
				onWork={onWork}
				onOpenDiscussion={() => {
					engaged.current = true;
					void signal(item, "open", { discussion: true });
				}}
				rowActions={actions}
			/>
		</li>
	);
}
