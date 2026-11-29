import { getOsSurface } from "@/lib/os-navigation";
import { useOsLocale } from "@/lib/use-os-locale";
import { CaretLeft, CaretRight } from "@phosphor-icons/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";

/**
 * The connections area has three tabs. Apps covers the apps in use and the
 * catalog to add more; Accounts covers every account those apps use, the
 * organization's and your own. The gateway is how all apps are reached, so it
 * is a line on Apps, not a tab.
 */
export const CAPABILITY_NAV_ITEMS = [
	{ id: "apps", label: "Apps", to: "/apps" },
	{ id: "accounts", label: "Accounts", to: "/admin/connections" },
	{
		id: "skills",
		get label() {
			return getOsSurface("skills").label;
		},
		to: "/skills",
	},
] as const;

/** Views inside a tab: each keeps its existing route. */
export const CAPABILITY_SUB_NAV_ITEMS = {
	apps: [
		{ id: "installed", label: "Installed", to: "/apps" },
		{ id: "browse", label: "Browse apps", to: "/explore/apps" },
	],
	accounts: [
		{ id: "organization", label: "Organization", to: "/admin/connections" },
		{ id: "personal", label: "Only you", to: "/account/connections" },
	],
} as const;

export type CapabilityView =
	| "installed"
	| "browse"
	| "skills"
	| "organization"
	| "personal";

export function capabilityTab(
	view: CapabilityView,
): (typeof CAPABILITY_NAV_ITEMS)[number]["id"] {
	if (view === "installed" || view === "browse") return "apps";
	if (view === "organization" || view === "personal") return "accounts";
	return "skills";
}

export const CAPABILITY_NAV_CLASSNAME =
	"flex min-w-0 max-w-full items-start gap-1 border-kumo-line border-b";
export const CAPABILITY_NAV_VIEWPORT_CLASSNAME =
	"min-w-0 flex-1 scroll-px-3 scroll-smooth overflow-x-auto overscroll-x-contain motion-reduce:scroll-auto";
export const CAPABILITY_NAV_TRACK_CLASSNAME =
	"flex w-max min-w-full items-center gap-2";
export const CAPABILITY_NAV_EDGE_TOLERANCE = 12;

export function getCapabilityNavOverflowState({
	clientWidth,
	scrollLeft,
	scrollWidth,
}: {
	clientWidth: number;
	scrollLeft: number;
	scrollWidth: number;
}) {
	return {
		canScrollBack: scrollLeft > CAPABILITY_NAV_EDGE_TOLERANCE,
		canScrollForward:
			scrollLeft + clientWidth < scrollWidth - CAPABILITY_NAV_EDGE_TOLERANCE,
	};
}

/** Navigation between distinct inventories; installation never implies a credential. */
export function CapabilityNavigation({ active }: { active: CapabilityView }) {
	const tab = capabilityTab(active);
	useOsLocale();
	const activeItemRef = useRef<HTMLSpanElement>(null);
	const viewportRef = useRef<HTMLDivElement>(null);
	const [overflowState, setOverflowState] = useState({
		canScrollBack: false,
		canScrollForward: false,
	});

	const updateOverflowState = useCallback(() => {
		const viewport = viewportRef.current;
		if (!viewport) return;
		const nextState = getCapabilityNavOverflowState({
			clientWidth: viewport.clientWidth,
			scrollLeft: viewport.scrollLeft,
			scrollWidth: viewport.scrollWidth,
		});
		// scrollIntoView can leave a tiny browser-dependent offset even when the
		// first destination is still the visible edge. Normalize that residue so
		// the back control does not consume space for a false edge.
		if (!nextState.canScrollBack && viewport.scrollLeft > 0) {
			viewport.scrollLeft = 0;
		}
		setOverflowState(nextState);
	}, []);

	// A route can enter this shared rail on either of its trailing items. Keep
	// the current destination visible without wrapping the information
	// architecture into a second row on narrow screens. Revealing an edge
	// control changes the viewport width, so repeat the reveal after either
	// control appears or disappears instead of leaving the active label clipped.
	useEffect(() => {
		activeItemRef.current?.scrollIntoView({
			block: "nearest",
			inline: "nearest",
		});
		const frame = requestAnimationFrame(updateOverflowState);
		return () => cancelAnimationFrame(frame);
	}, [
		tab,
		overflowState.canScrollBack,
		overflowState.canScrollForward,
		updateOverflowState,
	]);

	useEffect(() => {
		const viewport = viewportRef.current;
		if (!viewport) return;

		viewport.addEventListener("scroll", updateOverflowState, { passive: true });
		const resizeObserver =
			typeof ResizeObserver === "undefined"
				? null
				: new ResizeObserver(updateOverflowState);
		resizeObserver?.observe(viewport);
		updateOverflowState();

		return () => {
			viewport.removeEventListener("scroll", updateOverflowState);
			resizeObserver?.disconnect();
		};
	}, [updateOverflowState]);

	const scrollRail = (direction: -1 | 1) => {
		const viewport = viewportRef.current;
		if (!viewport) return;
		viewport.scrollBy({
			behavior: "auto",
			left: direction * Math.max(viewport.clientWidth * 0.75, 160),
		});
	};

	return (
		<nav
			aria-label="Apps, accounts and skills"
			data-capability-nav=""
			className={CAPABILITY_NAV_CLASSNAME}
		>
			{overflowState.canScrollBack ? (
				<Button
					aria-label="Scroll capability navigation left"
					className="shrink-0 bg-kumo-base"
					size="icon-sm"
					variant="outline"
					onClick={() => scrollRail(-1)}
				>
					<CaretLeft aria-hidden size={14} />
				</Button>
			) : null}
			<div
				ref={viewportRef}
				data-focus-ring="inset"
				className={CAPABILITY_NAV_VIEWPORT_CLASSNAME}
			>
				<div className={CAPABILITY_NAV_TRACK_CLASSNAME}>
					{CAPABILITY_NAV_ITEMS.map((item) => {
						const isActive = tab === item.id;
						return (
							<span
								key={item.id}
								ref={isActive ? activeItemRef : undefined}
								className="shrink-0"
							>
								<Link
									variant="plain"
									className="inline-flex min-h-10 items-center rounded-none border-transparent border-b-2 px-2 font-medium text-kumo-subtle type-tedix-label hover:text-kumo-strong aria-[current=page]:border-kumo-brand aria-[current=page]:text-kumo-strong focus-visible:outline-offset-[-2px] max-sm:min-h-11"
									href={item.to}
									aria-current={isActive ? "page" : undefined}
								>
									{item.label}
								</Link>
							</span>
						);
					})}
				</div>
			</div>
			{overflowState.canScrollForward ? (
				<Button
					aria-label="Scroll capability navigation right"
					className="shrink-0 bg-kumo-base"
					size="icon-sm"
					variant="outline"
					onClick={() => scrollRail(1)}
				>
					<CaretRight aria-hidden size={14} />
				</Button>
			) : null}
		</nav>
	);
}

export function CapabilityViewNavigation({
	active,
}: {
	active: Exclude<CapabilityView, "skills">;
}) {
	const apps = active === "installed" || active === "browse";
	const views = CAPABILITY_SUB_NAV_ITEMS[apps ? "apps" : "accounts"];
	return (
		<nav
			aria-label={apps ? "Apps views" : "Account owners"}
			data-capability-subnav=""
			className="flex min-w-0 flex-wrap items-center gap-0.5 rounded-md border border-kumo-line p-0.5"
		>
			{views.map((view) => (
				<Link
					key={view.id}
					variant="navigation"
					href={view.to}
					aria-current={active === view.id ? "page" : undefined}
				>
					{view.label}
				</Link>
			))}
		</nav>
	);
}
