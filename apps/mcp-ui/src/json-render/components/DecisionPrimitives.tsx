import { useEffect, useRef, useState, type ReactNode } from "react";
import { Badge } from "@tedix/widget-ui/badge";
import { safeLinkHref } from "@tedix/widget-ui/safe-url";

export function DecisionCardComponent({
	ask,
	context,
	confidence,
	ifYes,
	why,
	stakes,
	status,
	askLabel,
	overdue,
	draftedNotSent,
	children,
}: {
	ask: string;
	context?: string | null;
	confidence?: number | null;
	ifYes?: string | null;
	why?: string | null;
	stakes?: string | null;
	kind?: string | null;
	status?: string | null;
	askLabel?: string | null;
	overdue?: boolean | null;
	draftedNotSent?: boolean | null;
	children?: ReactNode;
}) {
	return (
		<article
			className="w-full min-w-0 shrink-0 basis-full snap-center break-words rounded-xl border border-border bg-card p-5 text-card-foreground"
			aria-label={ask}
		>
			{(askLabel || overdue || draftedNotSent) && (
				<div className="mb-3 flex flex-wrap gap-2">
					{askLabel && <Badge variant="secondary">{askLabel}</Badge>}
					{overdue && <Badge variant="destructive">Overdue</Badge>}
					{draftedNotSent && <Badge variant="warning">Drafted, not sent</Badge>}
				</div>
			)}
			<h2 className="text-xl font-semibold">{ask}</h2>
			{context && <p className="mt-3">{context}</p>}
			{ifYes && (
				<p className="mt-3">
					<strong>If yes:</strong> {ifYes}
				</p>
			)}
			{why && <p className="mt-3">{why}</p>}
			{stakes && <p className="mt-4 text-sm">{stakes}</p>}
			{ifYes && (
				<p className="mt-3 text-sm text-muted-foreground">
					{confidence == null
						? "Confidence not assessed"
						: `${Math.round(confidence * 100)}% sure`}
				</p>
			)}
			{status && (
				<p role="status" className="mt-3 text-sm">
					{status}
				</p>
			)}
			<fieldset disabled={Boolean(status)} className="mt-4 min-w-0 space-y-3">
				{children}
			</fieldset>
		</article>
	);
}

export function DecisionDetailsComponent({
	label = "Details",
	children,
}: {
	label?: string;
	children?: ReactNode;
}) {
	return (
		<details className="space-y-3">
			<summary className="min-h-11 cursor-pointer py-3 text-sm">
				{label}
			</summary>
			{children}
		</details>
	);
}

export function SwipeStackComponent({
	children,
	label,
}: {
	children?: ReactNode;
	label?: string | null;
}) {
	const rail = useRef<HTMLDivElement>(null);
	const [canGoBack, setCanGoBack] = useState(false);
	const [canGoForward, setCanGoForward] = useState(false);
	useEffect(() => {
		const element = rail.current;
		if (!element) return;
		const updateDirections = () => {
			const end = element.scrollWidth - element.clientWidth;
			// Fractional widths can leave the rail just short of either end.
			setCanGoBack(element.scrollLeft > 1);
			setCanGoForward(element.scrollLeft < end - 1);
		};
		const sizes = new ResizeObserver(updateDirections);
		const observeCards = () => {
			sizes.disconnect();
			sizes.observe(element);
			for (const card of element.children) sizes.observe(card);
			updateDirections();
		};
		const cards = new MutationObserver(observeCards);
		cards.observe(element, { childList: true });
		element.addEventListener("scroll", updateDirections, { passive: true });
		observeCards();
		return () => {
			sizes.disconnect();
			cards.disconnect();
			element.removeEventListener("scroll", updateDirections);
		};
	}, []);
	const move = (direction: number) => {
		const element = rail.current;
		if (element)
			element.scrollBy({
				left: direction * element.clientWidth,
				behavior: "smooth",
			});
	};
	return (
		<section
			aria-label={label ?? "Cards"}
			className="w-full min-w-0 max-w-full space-y-3"
		>
			{/* aria-disabled keeps keyboard focus on a button that reaches an end. */}
			<div className="flex justify-between gap-3">
				<button
					type="button"
					onClick={() => canGoBack && move(-1)}
					aria-disabled={!canGoBack}
					aria-label="Previous card"
					className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
				>
					← Previous
				</button>
				<button
					type="button"
					onClick={() => canGoForward && move(1)}
					aria-disabled={!canGoForward}
					aria-label="Next card"
					className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
				>
					Next →
				</button>
			</div>
			<div
				ref={rail}
				tabIndex={0}
				aria-label="Use arrow keys or swipe to browse cards"
				className="flex snap-x snap-mandatory gap-4 overflow-x-auto overscroll-x-contain"
				onKeyDown={(event) => {
					if (event.target !== event.currentTarget) return;
					if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
						event.preventDefault();
						move(event.key === "ArrowRight" ? 1 : -1);
					}
				}}
			>
				{children}
			</div>
		</section>
	);
}

export function ProvenanceBadgeComponent({
	label,
	evidenceUrl,
}: {
	label?: string | null;
	evidenceUrl?: string | null;
}) {
	if (!label) return null;
	const href = safeLinkHref(evidenceUrl ?? undefined);
	return (
		<p className="text-xs text-muted-foreground">
			{label}
			{href && (
				<>
					{" "}
					·{" "}
					<a href={href} target="_blank" rel="noreferrer">
						Evidence
					</a>
				</>
			)}
		</p>
	);
}

export function DeadlineChipComponent({ value }: { value?: string | null }) {
	return value ? (
		<p className="text-xs text-muted-foreground">
			Due <time dateTime={value}>{value}</time>
		</p>
	) : null;
}

export function DraftPreviewComponent({
	body,
	recipient,
	subject,
}: {
	body?: string | null;
	recipient?: string | null;
	subject?: string | null;
}) {
	if (!body) return null;
	return (
		<section
			aria-label="Draft preview"
			className="rounded-lg border border-border p-3 text-sm"
		>
			<h3 className="font-medium">Draft</h3>
			{recipient && <p>To: {recipient}</p>}
			{subject && <p>Subject: {subject}</p>}
			<p className="mt-2 whitespace-pre-wrap break-words">{body}</p>
		</section>
	);
}

export function OptionListComponent({
	items,
}: {
	items?: { id: string; label: string; consequence?: string | null }[] | null;
}) {
	if (!items?.length) return null;
	return (
		<ul className="space-y-2 text-sm">
			{items.map((item) => (
				<li key={item.id}>
					<span className="font-medium">{item.label}</span>
					{item.consequence && <span> · {item.consequence}</span>}
				</li>
			))}
		</ul>
	);
}
