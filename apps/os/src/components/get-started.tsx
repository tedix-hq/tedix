import { germanCopy } from "@/shared/os-copy-de";
import { useOsLocale } from "@/lib/use-os-locale";
import { createContext, useContext, useEffect, useRef } from "react";
import { ListChecks } from "@phosphor-icons/react";
import { installedAppsQueryOptions } from "@/lib/query-options/apps";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { SidebarMenu, SidebarMenuButton } from "@/components/kumo/sidebar";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { isLocalAiUnavailable } from "@/lib/local-inference";
import { dispatcherHealthQueryOptions } from "@/lib/query-options/work-operations";
import { osQuery } from "@/lib/os-query-options";
import {
	MEMBERS_PAGE_SIZE,
	membersListQueryOptions,
	operationalContextQueryOptions,
	userProfileQueryOptions,
} from "@/lib/query-options/admin";
import { activeWorkspacesQueryOptions } from "@/lib/query-options/workspaces";
import { storedAccountsQueryOptions } from "@/lib/stored-accounts";

interface GetStartedStep {
	id: string;
	title: string;
	description: string;
	to: string;
	search?: Record<string, unknown>;
	done: boolean;
	/** The person may skip it; a skipped step counts as done. */
	optional?: boolean;
	skipped?: boolean;
}

/**
 * The first steps, read from what the organization already has rather than
 * from stored ticks. Null while the person has hidden the list or not yet
 * been through the welcome.
 */
function useAllGetStartedSteps(): GetStartedStep[] | null {
	useOsLocale();
	const profile = useQuery(userProfileQueryOptions());
	const enabled =
		profile.data?.welcomeCompleted === true &&
		profile.data.getStartedHidden !== true;
	const read = { enabled, staleTime: 60_000, retry: false };
	// Counts archived chats, which the recent lists leave out. A send refreshes
	// this read; it stops once there is a chat, because the step is done then.
	const chats = useQuery({
		...osQuery.workspaceUnread.hasChats.queryOptions({ input: {} }),
		...read,
		meta: LIVE_QUERY_META,
		enabled: (query) => enabled && !query.state.data?.hasChats,
	});
	const personalAccounts = useInfiniteQuery({
		...storedAccountsQueryOptions("personal"),
		...read,
	});
	const sharedAccounts = useInfiniteQuery({
		...storedAccountsQueryOptions("organization"),
		...read,
	});
	const computers = useQuery({ ...dispatcherHealthQueryOptions(), ...read });
	const workspaces = useQuery({ ...activeWorkspacesQueryOptions(), ...read });
	const context = useQuery({ ...operationalContextQueryOptions(), ...read });
	const organization = context.data?.organization;
	const hasAccount = [personalAccounts, sharedAccounts].some(({ data }) =>
		data?.rows.some((row) => row.hasStoredGrant),
	);
	const readInstalled =
		enabled &&
		!hasAccount &&
		context.data?.authority.permissions.includes("os:author") === true;
	const installed = useInfiniteQuery({
		...installedAppsQueryOptions(),
		...read,
		enabled: readInstalled,
	});
	const hasPublicApp = installed.data?.pages.some((page) =>
		page.data.some((app) => app.noSignIn),
	);
	// Only someone who can invite people is asked to.
	const canInvite =
		organization !== undefined &&
		organization.type !== "personal" &&
		context.data?.authority.permissions.includes("team:manage") === true;
	const members = useQuery({
		...membersListQueryOptions({
			organizationId: organization?.id ?? "",
			limit: MEMBERS_PAGE_SIZE,
			offset: 0,
		}),
		...read,
		enabled: enabled && canInvite,
	});
	const people = members.data?.data.filter(
		(member) =>
			!member.tediId && (member.kind === undefined || member.kind === "human"),
	);
	if (
		!enabled ||
		chats.isPending ||
		personalAccounts.isPending ||
		sharedAccounts.isPending ||
		computers.isPending ||
		workspaces.isPending ||
		context.isPending ||
		(readInstalled && installed.isPending) ||
		(canInvite && members.isPending)
	)
		return null;
	const permissions = context.data?.authority.permissions;
	if (permissions?.includes("os:read") && !permissions.includes("os:author"))
		return null;
	const hasComputer = (computers.data?.data.length ?? 0) > 0;
	const computerSkipped =
		!hasComputer && profile.data?.computerStepSkipped === true;
	const steps: GetStartedStep[] = [
		// Chat is off on this Mac: nobody can do this step, so it is not listed.
		...(isLocalAiUnavailable()
			? []
			: [
					{
						id: "question",
						title: germanCopy("Ask your first question", "Erste Frage stellen"),
						description: germanCopy(
							"Start a chat and ask Tedix to research, draft or plan.",
							"Starte einen Chat und bitte Tedix, etwas zu recherchieren, zu entwerfen oder zu planen.",
						),
						to: "/chat",
						done: chats.data?.hasChats === true,
					},
				]),
		{
			id: "workspace",
			title: germanCopy("Create a workspace", "Arbeitsbereich erstellen"),
			description: germanCopy(
				"Keep a project's chats, files and apps in one place.",
				"Sammle die Chats, Dateien und Apps eines Projekts an einem Ort.",
			),
			to: "/workspaces",
			done: (workspaces.data?.items.length ?? 0) > 0,
		},
		{
			id: "tools",
			title: germanCopy("Connect your tools", "Werkzeuge verbinden"),
			description: germanCopy(
				"Add an app. Sign in only if it needs an account.",
				"Füge eine App hinzu. Melde dich nur an, wenn sie ein Konto braucht.",
			),
			to: "/explore/apps",
			done: hasAccount || Boolean(hasPublicApp),
		},
		...(canInvite
			? [
					{
						id: "teammate",
						title: germanCopy(
							"Invite a teammate",
							"Jemanden ins Team einladen",
						),
						description: germanCopy(
							"Send an email so someone else can join.",
							"Verschicke eine Einladung per E-Mail.",
						),
						to: "/team",
						search: { tab: "members", invite: true },
						done: (people?.length ?? 0) > 1,
					},
				]
			: []),
		{
			id: "computer",
			title: germanCopy(
				"Set up this computer (optional)",
				"Diesen Computer einrichten (optional)",
			),
			description: germanCopy(
				"Choose which apps can do work on this computer. Skip this if you use none of them.",
				"Wähle, welche Apps auf diesem Computer Aufgaben übernehmen dürfen. Überspringe diesen Schritt, wenn du keine davon nutzt.",
			),
			to: "/install",
			done: hasComputer || computerSkipped,
			optional: true,
			skipped: computerSkipped,
		},
	];
	return steps;
}

/** The first steps while one is still open; null once all are done. */
export function useGetStartedSteps(): GetStartedStep[] | null {
	const steps = useAllGetStartedSteps();
	return steps?.every((step) => step.done) ? null : steps;
}

export const OpenGetStartedContext = createContext<(() => void) | null>(null);

export function useFirstStep() {
	const open = useContext(OpenGetStartedContext);
	const steps = useGetStartedSteps();
	if (!open || !steps) return null;
	// Someone who joined an organization that is already set up still has
	// their own first question ahead of them.
	const untouched = steps.every((step) => !step.done || step.skipped);
	const question = steps.some((step) => step.id === "question" && !step.done);
	return untouched || question ? { open, untouched } : null;
}

/** The sidebar entry that reopens the list until every step is done. */
export function GetStartedEntry({ onOpen }: { onOpen: () => void }) {
	const steps = useAllGetStartedSteps();
	const finished = steps?.every((step) => step.done);
	// The entry leaves the sidebar with the last step, so say why. Only a step
	// finished while the list was showing counts, not a list that loads done.
	const wasOpen = useRef(false);
	useEffect(() => {
		if (finished && wasOpen.current)
			toast.success(
				germanCopy(
					"You're ready. Every step of Get started is done.",
					"Alles bereit. Du hast alle ersten Schritte erledigt.",
				),
			);
		wasOpen.current = finished === false;
	}, [finished]);
	if (!steps || finished) return null;
	const done = steps.filter((step) => step.done).length;
	const progress = germanCopy(
		`${done} of ${steps.length}`,
		`${done} von ${steps.length}`,
	);
	return (
		<SidebarMenu aria-label={germanCopy("Get started", "Loslegen")}>
			<SidebarMenuButton
				icon={ListChecks}
				onClick={onOpen}
				tooltip={germanCopy(
					`Get started: ${progress} done`,
					`Loslegen: ${progress} erledigt`,
				)}
			>
				{germanCopy("Get started", "Loslegen")}
				<span className="ml-auto text-kumo-subtle tabular-nums group-data-[state=collapsed]/sidebar:hidden">
					{progress}
				</span>
			</SidebarMenuButton>
		</SidebarMenu>
	);
}
