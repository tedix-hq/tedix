import { CircleNotch, Monitor, X } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
} from "@/components/kumo/dropdown-menu";

type BrowserTab = {
	key: number;
	title: string;
	origin: string;
	loading: boolean;
};

const attribute = "data-tedix-person-browser";
type Snapshot = { selected: number | null; tabs: BrowserTab[] };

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
	};
}

export function PersonBrowserMenu({ available }: { available: boolean }) {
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
		</DropdownMenuGroup>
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
	const label = tab.title || tab.origin || "New tab";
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
				{tab.loading ? (
					<CircleNotch aria-label="Loading" className="animate-spin" />
				) : (
					<Monitor aria-hidden />
				)}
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

export function PersonBrowserSlot({ selected }: { selected: number }) {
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
		</div>
	);
}
