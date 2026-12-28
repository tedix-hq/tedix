import { createContext, useContext } from "react";
import { CheckCircle, Circle, ListChecks } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { OsRouterLink } from "@/components/kumo/link-provider";
import { SidebarMenu, SidebarMenuButton } from "@/components/kumo/sidebar";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { LIVE_QUERY_META } from "@/lib/live-meta";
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
 * The remaining first steps, read from what the organization already has
 * rather than from stored ticks. Null while the person has finished them all,
 * hidden the list, or not yet been through the welcome.
 */
function useGetStartedSteps(): GetStartedStep[] | null {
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
	const personalAccounts = useQuery({
		...storedAccountsQueryOptions("personal"),
		...read,
	});
	const sharedAccounts = useQuery({
		...storedAccountsQueryOptions("organization"),
		...read,
	});
	const computers = useQuery({ ...dispatcherHealthQueryOptions(), ...read });
	const workspaces = useQuery({ ...activeWorkspacesQueryOptions(), ...read });
	const context = useQuery({ ...operationalContextQueryOptions(), ...read });
	const organization = context.data?.organization;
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
		(canInvite && members.isPending)
	)
		return null;
	const hasComputer = (computers.data?.data.length ?? 0) > 0;
	const computerSkipped =
		!hasComputer && profile.data?.computerStepSkipped === true;
	const steps: GetStartedStep[] = [
		{
			id: "question",
			title: "Ask your first question",
			description: "Start a chat and ask Tedix to research, draft or plan.",
			to: "/chat",
			done: chats.data?.hasChats === true,
		},
		{
			id: "workspace",
			title: "Create a workspace",
			description: "Keep a project's chats, files and apps in one place.",
			to: "/workspaces",
			done: (workspaces.data?.items.length ?? 0) > 0,
		},
		{
			id: "tools",
			title: "Connect your tools",
			description:
				"Add an app and connect your account so agents can work with it.",
			to: "/explore/apps",
			done: [personalAccounts, sharedAccounts].some(({ data }) =>
				data?.rows.some((row) => row.hasStoredGrant),
			),
		},
		...(canInvite
			? [
					{
						id: "teammate",
						title: "Invite a teammate",
						description: "Send an email so someone else can join.",
						to: "/team",
						search: { tab: "members", invite: true },
						done: (people?.length ?? 0) > 1,
					},
				]
			: []),
		{
			id: "computer",
			title: "Set up this computer (optional)",
			description:
				"Choose which apps can do work on this computer. Skip this if you use none of them.",
			to: "/install",
			done: hasComputer || computerSkipped,
			optional: true,
			skipped: computerSkipped,
		},
	];
	return steps.every((step) => step.done) ? null : steps;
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
	const steps = useGetStartedSteps();
	if (!steps) return null;
	const done = steps.filter((step) => step.done).length;
	const progress = `${done} of ${steps.length}`;
	return (
		<SidebarMenu aria-label="Get started">
			<SidebarMenuButton
				icon={ListChecks}
				onClick={onOpen}
				tooltip={`Get started: ${progress} done`}
			>
				Get started
				<span className="ml-auto text-kumo-subtle tabular-nums group-data-[state=collapsed]/sidebar:hidden">
					{progress}
				</span>
			</SidebarMenuButton>
		</SidebarMenu>
	);
}

export function GetStartedChecklist({ onClose }: { onClose: () => void }) {
	const queryClient = useQueryClient();
	const steps = useGetStartedSteps();
	const hide = useMutation({
		mutationFn: () =>
			osApi.userProfile.completeWelcome({ hideChecklist: true }),
		onSuccess: () => {
			queryClient.setQueryData(userProfileQueryOptions().queryKey, (profile) =>
				profile ? { ...profile, getStartedHidden: true } : profile,
			);
			onClose();
		},
	});
	const skip = useMutation({
		mutationFn: () =>
			osApi.userProfile.completeWelcome({ skipComputerStep: true }),
		onSuccess: () => {
			queryClient.setQueryData(userProfileQueryOptions().queryKey, (profile) =>
				profile ? { ...profile, computerStepSkipped: true } : profile,
			);
		},
	});
	// Reopening continues at the first step that still needs action.
	const next = steps?.find((step) => !step.done);
	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Get started</DialogTitle>
					<DialogDescription>
						{steps
							? "Each step is ticked once it is done. Pick up where you left off."
							: "You're ready. Every step is done."}
					</DialogDescription>
				</DialogHeader>
				<ul className="m-0 grid list-none gap-1 p-0">
					{steps?.map((step) => (
						<li className="flex items-center gap-2" key={step.id}>
							<OsRouterLink
								className="flex min-w-0 flex-1 items-start gap-3 rounded-md px-2 py-2 text-kumo-default no-underline hover:bg-kumo-tint focus-visible:outline-2 focus-visible:outline-kumo-focus"
								onClick={onClose}
								to={step.to}
								search={step.search}
							>
								{step.done ? (
									<CheckCircle
										aria-label={step.skipped ? "Skipped" : "Done"}
										className="mt-0.5 shrink-0 text-kumo-success"
										size={18}
										weight="fill"
									/>
								) : (
									<Circle
										aria-label="Not done yet"
										className="mt-0.5 shrink-0 text-kumo-subtle"
										size={18}
									/>
								)}
								<span className="grid gap-0.5">
									<Text as="span" weight="medium">
										{step.title}
									</Text>
									<Text as="span" role="label" tone="secondary">
										{step.description}
									</Text>
								</span>
							</OsRouterLink>
							{step.optional && !step.done ? (
								<Button
									aria-label={`Skip: ${step.title}`}
									disabled={skip.isPending}
									onClick={() => skip.mutate()}
									variant="ghost"
								>
									Skip
								</Button>
							) : null}
						</li>
					))}
				</ul>
				{skip.isError ? (
					<p role="alert">
						The step was not skipped. Check your connection and try again.
					</p>
				) : null}
				{hide.isError ? (
					<p role="alert">
						The list was not hidden. Check your connection and try again.
					</p>
				) : null}
				<DialogFooter>
					<Button
						disabled={hide.isPending}
						onClick={() => hide.mutate()}
						variant="ghost"
					>
						Hide this list
					</Button>
					{next ? (
						<Button
							onClick={onClose}
							render={<OsRouterLink to={next.to} search={next.search} />}
						>
							Continue: {next.title}
						</Button>
					) : (
						<Button onClick={onClose}>Close</Button>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
