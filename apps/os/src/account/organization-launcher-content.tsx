import { MagnifyingGlass, Signpost } from "@phosphor-icons/react";
import {
	type KeyboardEvent,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { Kbd } from "@/components/kumo/kbd";
import { Collection } from "@/components/kumo/page";
import { SearchInput } from "@/components/kumo/search-input";
import { Text } from "@/components/kumo/text";
import type { LauncherWorkspace } from "./launcher-routing";
import { OrganizationLauncherRow } from "./organization-launcher-row";

const RECENT_WORKSPACES_KEY = "tedix:recent-workspaces";

function readRecentWorkspaceIds(): string[] {
	if (typeof window === "undefined") return [];
	try {
		const value = JSON.parse(
			window.localStorage.getItem(RECENT_WORKSPACES_KEY) ?? "[]",
		);
		return Array.isArray(value)
			? value.filter((entry): entry is string => typeof entry === "string")
			: [];
	} catch {
		return [];
	}
}

export function OrganizationLauncherContent({
	workspaces,
	blockedReturnTarget = false,
	localEvaluation = false,
	onLeft,
}: {
	workspaces: readonly LauncherWorkspace[];
	blockedReturnTarget?: boolean;
	localEvaluation?: boolean;
	onLeft?: () => void;
}) {
	const [query, setQuery] = useState("");
	const [recentWorkspaceIds, setRecentWorkspaceIds] = useState(
		readRecentWorkspaceIds,
	);
	const searchRef = useRef<HTMLInputElement>(null);
	const normalizedQuery = query.trim().toLocaleLowerCase();
	const sortedWorkspaces = useMemo(() => {
		const recency = new Map(
			recentWorkspaceIds.map((organizationId, index) => [
				organizationId,
				index,
			]),
		);
		return [...workspaces].sort((left, right) => {
			const leftIndex = recency.get(left.organizationId);
			const rightIndex = recency.get(right.organizationId);
			if (leftIndex !== undefined || rightIndex !== undefined) {
				if (leftIndex === undefined) return 1;
				if (rightIndex === undefined) return -1;
				return leftIndex - rightIndex;
			}
			return left.name.localeCompare(right.name);
		});
	}, [recentWorkspaceIds, workspaces]);
	const visibleWorkspaces = useMemo(
		() =>
			normalizedQuery.length === 0
				? sortedWorkspaces
				: sortedWorkspaces.filter((workspace) =>
						[workspace.name, workspace.slug]
							.join("\n")
							.toLocaleLowerCase()
							.includes(normalizedQuery),
					),
		[normalizedQuery, sortedWorkspaces],
	);
	const workspaceCountLabel = `${visibleWorkspaces.length} ${
		visibleWorkspaces.length === 1 ? "organization" : "organizations"
	}`;
	useEffect(() => {
		const focusSearch = (event: globalThis.KeyboardEvent) => {
			const target = event.target;
			if (
				event.key !== "/" ||
				event.metaKey ||
				event.ctrlKey ||
				event.altKey ||
				(target instanceof HTMLElement &&
					(target.isContentEditable ||
						/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)))
			)
				return;
			event.preventDefault();
			searchRef.current?.focus();
		};
		window.addEventListener("keydown", focusSearch);
		return () => window.removeEventListener("keydown", focusSearch);
	}, []);
	const recordWorkspaceOpen = (organizationId: string) => {
		const next = [
			organizationId,
			...recentWorkspaceIds.filter((id) => id !== organizationId),
		].slice(0, 8);
		setRecentWorkspaceIds(next);
		try {
			window.localStorage.setItem(RECENT_WORKSPACES_KEY, JSON.stringify(next));
		} catch {
			// A blocked storage API must never block navigation.
		}
	};
	const moveWorkspaceFocus = (event: KeyboardEvent<HTMLUListElement>) => {
		if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
		const links = Array.from(
			event.currentTarget.querySelectorAll<HTMLAnchorElement>(
				"[data-workspace-link]",
			),
		);
		const current = links.indexOf(document.activeElement as HTMLAnchorElement);
		if (current < 0) return;
		event.preventDefault();
		const offset = event.key === "ArrowDown" ? 1 : -1;
		links[(current + offset + links.length) % links.length]?.focus();
	};

	return (
		<>
			{blockedReturnTarget ? (
				<Alert variant="destructive">
					<AlertTitle>That organization is not available</AlertTitle>
					<AlertDescription>
						Pick an organization you are a member of from the list below.
					</AlertDescription>
				</Alert>
			) : null}
			{workspaces.length > 0 ? (
				<SearchInput
					containerClassName="w-full"
					ref={searchRef}
					aria-label="Search organizations"
					placeholder="Search organizations"
					value={query}
					onChange={(event) => setQuery(event.target.value)}
					trailing={
						<>
							<Text
								as="span"
								role="label"
								tone="secondary"
								className="whitespace-nowrap tabular-nums max-[460px]:hidden"
								aria-live="polite"
							>
								{workspaceCountLabel}
							</Text>
							<Kbd>/</Kbd>
						</>
					}
				/>
			) : null}
			{workspaces.length === 0 ? (
				<Empty appearance="quiet" className="min-h-55">
					<EmptyHeader>
						<EmptyMedia variant="icon">
							<Signpost />
						</EmptyMedia>
						<EmptyTitle>No organization yet</EmptyTitle>
						<EmptyDescription>
							Ask an administrator for an invite or create an organization.
						</EmptyDescription>
					</EmptyHeader>
				</Empty>
			) : visibleWorkspaces.length === 0 ? (
				<Empty appearance="quiet" className="min-h-55">
					<EmptyHeader>
						<EmptyMedia variant="icon">
							<MagnifyingGlass />
						</EmptyMedia>
						<EmptyTitle>No matching organization</EmptyTitle>
						<EmptyDescription>
							Try another name or web address.
						</EmptyDescription>
					</EmptyHeader>
					<EmptyContent>
						<Button size="sm" variant="secondary" onClick={() => setQuery("")}>
							Clear search
						</Button>
					</EmptyContent>
				</Empty>
			) : (
				<Collection aria-label="Organizations" onKeyDown={moveWorkspaceFocus}>
					{visibleWorkspaces.map((workspace) => (
						<li key={workspace.organizationId}>
							<OrganizationLauncherRow
								workspace={workspace}
								onOpen={recordWorkspaceOpen}
								onLeft={onLeft}
							/>
						</li>
					))}
				</Collection>
			)}
			{localEvaluation ? (
				<Text role="caption" tone="secondary" className="pt-1 text-center">
					This local profile stays on your machine, separate from production.
				</Text>
			) : null}
		</>
	);
}
