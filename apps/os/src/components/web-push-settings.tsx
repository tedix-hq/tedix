import { Computer, computer } from "@/lib/this-computer";
import { Bell, BellSlash } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { osApi } from "@/lib/api";
import { desktopShell } from "@/lib/desktop-shell";
import { errorMessage } from "@/lib/orpc-error";
import { commandPaletteWorkspacesQueryOptions } from "@/lib/query-options/workspaces";
import { osQuery } from "@/lib/os-query-options";
import { settingsPagePath } from "@/lib/os-settings-pages";
import { projectListPagesQueryOptions } from "@/lib/query-options/projects";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { LoadError } from "@/components/kumo/alert";
import { Link } from "@/components/kumo/link";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import {
	PageSection,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SectionDescription,
} from "@/components/kumo/page";
import { SettingsRow, SettingsRows } from "@/components/kumo/settings-row";

const INITIAL_ROWS = 4;
const deviceDescriptions = {
	unsupported:
		"Push is unavailable in this browser. On iPhone, open Tedix from your Home Screen.",
	checking: "Checking this browser…",
	unknown: "Could not check this browser.",
	blocked: "Notifications are blocked. Allow them in your browser settings.",
	on: "Notifications are on for this browser.",
	off: "Notifications are off for this browser.",
};

function MuteGroup({
	name,
	description,
	items,
	mutedIds,
	pages,
	saving,
	onChange,
}: {
	name: "projects" | "workspaces";
	description: string;
	items: { id: string; name: string }[];
	mutedIds: string[];
	pages: Pick<
		ReturnType<typeof useInfiniteQuery>,
		| "hasNextPage"
		| "isFetching"
		| "isPending"
		| "isFetchingNextPage"
		| "isFetchNextPageError"
		| "error"
		| "fetchNextPage"
		| "refetch"
	>;
	saving: boolean;
	onChange: (id: string, checked: boolean) => void;
}) {
	const [search, setSearch] = useState("");
	const [onlyMuted, setOnlyMuted] = useState(false);
	const [limit, setLimit] = useState(INITIAL_ROWS);
	const filter = useRef<HTMLButtonElement>(null);
	const restoring = useRef<Element | null>(null);
	useEffect(() => {
		if (saving || !restoring.current) return;
		if (
			!restoring.current.isConnected &&
			document.activeElement === document.body
		)
			filter.current?.focus();
		restoring.current = null;
	}, [saving, mutedIds]);
	const muted = new Set(mutedIds);
	const loaded = [...new Map(items.map((item) => [item.id, item])).values()];
	const query = search.trim().toLowerCase();
	const matches = loaded.filter(
		(item) =>
			(!onlyMuted || muted.has(item.id)) &&
			item.name.toLowerCase().includes(query),
	);
	const title = name === "projects" ? "Projects" : "Workspaces";
	return (
		<PageSection aria-label={title}>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>{title}</SectionTitle>
					<SectionDescription>{description}</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<div className="flex min-w-0 flex-wrap items-center gap-2">
				<Input
					type="search"
					className="min-w-0 flex-1"
					aria-label={`Find ${name}`}
					placeholder={`Find ${name}`}
					value={search}
					onChange={(event) => {
						setSearch(event.target.value);
						setLimit(INITIAL_ROWS);
					}}
				/>
				<Button
					ref={filter}
					size="sm"
					variant={onlyMuted ? "secondary" : "outline"}
					aria-pressed={onlyMuted}
					disabled={pages.isPending || (!!pages.error && !loaded.length)}
					onClick={() => {
						setOnlyMuted(!onlyMuted);
						setLimit(INITIAL_ROWS);
					}}
				>
					<BellSlash aria-hidden /> Muted
					{(loaded.length > 0 || (!pages.isPending && !pages.error)) &&
						` · ${loaded.filter((item) => muted.has(item.id)).length}`}
				</Button>
			</div>
			{pages.hasNextPage && (
				<Text tone="secondary" role="caption">
					Search and muted count cover {loaded.length} loaded {name}.
				</Text>
			)}
			{pages.isPending && <Text tone="secondary">Loading {name}…</Text>}
			{matches.length > 0 ? (
				<SettingsRows>
					{matches.slice(0, limit).map((item) => (
						<SettingsRow
							key={item.id}
							title={item.name}
							icon={muted.has(item.id) ? BellSlash : Bell}
						>
							<Switch
								aria-label={`Mute ${item.name}`}
								checked={muted.has(item.id)}
								aria-disabled={saving}
								onCheckedChange={(checked) => {
									if (saving) return;
									if (onlyMuted && !checked)
										restoring.current = document.activeElement;
									onChange(item.id, checked);
								}}
							/>
						</SettingsRow>
					))}
				</SettingsRows>
			) : (
				!pages.isPending &&
				(!pages.error || loaded.length > 0) && (
					<Text tone="secondary">
						No {onlyMuted ? "muted " : ""}
						{name}
						{search.trim() ? " match your search" : ""}
						{pages.hasNextPage ? " in the loaded list" : ""}.
					</Text>
				)
			)}
			{matches.length > limit && (
				<Button
					size="sm"
					variant="outline"
					onClick={() => setLimit(limit + 10)}
				>
					Show more {name} ({matches.length - limit})
				</Button>
			)}
			{pages.error ? (
				<LoadError
					title={`${pages.isFetchNextPageError ? `More ${name}` : title} could not be loaded.`}
					error={pages.error}
					retrying={pages.isFetching}
					onRetry={() =>
						pages.isFetchNextPageError ? pages.fetchNextPage() : pages.refetch()
					}
				/>
			) : (
				pages.hasNextPage && (
					<Button
						size="sm"
						variant="outline"
						disabled={pages.isFetching}
						loading={pages.isFetchingNextPage}
						onClick={() => void pages.fetchNextPage()}
					>
						Load more {name}
					</Button>
				)
			)}
		</PageSection>
	);
}

export function WebPushSettings() {
	const cache = useQueryClient();
	const status = useQuery(
		osQuery.webPush.getStatus.queryOptions({ input: {} }),
	);
	// Without push keys the push rows and project mutes do nothing, so they stay
	// hidden until an installation sets the keys. Workspace mutes also quiet
	// unread counts, so they always show.
	const pushOn = status.data?.enabled === true;
	const projectPages = useInfiniteQuery({
		...projectListPagesQueryOptions(100),
		enabled: pushOn,
	});
	const projects = projectPages.data?.pages.flatMap((page) => page.data) ?? [];
	const workspaces = useInfiniteQuery(
		commandPaletteWorkspacesQueryOptions(100),
	);
	const [subscriptionState, setSubscriptionState] = useState<
		"on" | "off" | "checking" | "unknown"
	>("checking");
	const [check, setCheck] = useState(0);
	const supported =
		"serviceWorker" in navigator &&
		"PushManager" in window &&
		"Notification" in window;
	const deviceState = !supported
		? "unsupported"
		: Notification.permission === "denied"
			? "blocked"
			: subscriptionState;
	useEffect(() => {
		let current = true;
		if (supported)
			void navigator.serviceWorker
				.getRegistration()
				.then(async (registration) => {
					const subscription =
						await registration?.pushManager.getSubscription();
					if (current) setSubscriptionState(subscription ? "on" : "off");
				})
				.catch(() => {
					if (current) setSubscriptionState("unknown");
				});
		return () => {
			current = false;
		};
	}, [supported, check]);
	const device = useMutation({
		mutationFn: async () => {
			if (subscriptionState === "on") {
				const registration = await navigator.serviceWorker.getRegistration();
				const subscription = await registration?.pushManager.getSubscription();
				if (subscription) {
					await osApi.webPush.unsubscribe({ endpoint: subscription.endpoint });
					await subscription.unsubscribe();
				}
				setSubscriptionState("off");
				return;
			}
			// Called only by the person's click, including on installed iOS PWAs.
			if ((await Notification.requestPermission()) !== "granted")
				throw new Error(
					"Allow notifications in your browser or device settings to enable push.",
				);
			const registration = await navigator.serviceWorker.register("/sw.js", {
				scope: "/",
			});
			await navigator.serviceWorker.ready;
			const key = status.data?.publicKey;
			if (!key)
				throw new Error("Push is not configured for this installation.");
			const subscription = await registration.pushManager.subscribe({
				userVisibleOnly: true,
				applicationServerKey: key,
			});
			const json = subscription.toJSON();
			if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth)
				throw new Error("The browser did not provide a push subscription.");
			const result = await osApi.webPush.subscribe({
				endpoint: json.endpoint,
				expirationTime: json.expirationTime ?? null,
				keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
			});
			if (!result.enabled) {
				await subscription.unsubscribe();
				throw new Error("Push is not configured for this installation.");
			}
			setSubscriptionState("on");
		},
	});
	const test = useMutation({
		mutationFn: () => osApi.webPush.sendTest({}),
	});
	const mute = useMutation({
		mutationFn: (input: {
			mutedProjectIds: string[];
			mutedWorkspaceIds?: string[];
			mutedWorkspaceUntil?: Record<string, string>;
		}) => osApi.webPush.setPreferences(input),
		onSuccess: (preferences, input) => {
			cache.setQueryData(
				osQuery.webPush.getStatus.queryOptions({ input: {} }).queryKey,
				(old) => old && { ...old, preferences },
			);
			if (input.mutedWorkspaceIds)
				return cache.invalidateQueries({
					queryKey: osQuery.workspaceUnread.key(),
				});
		},
	});
	const preferences = status.data?.preferences;
	function updateIds(ids: string[], id: string, checked: boolean) {
		return checked
			? [...new Set([...ids, id])]
			: ids.filter((existing) => existing !== id);
	}
	return (
		<>
			<PageSection>
				<SectionHeader>
					<SectionHeading>
						<SectionTitle>Push notifications</SectionTitle>
						<SectionDescription>
							{status.isSuccess && !pushOn ? (
								desktopShell() ? (
									<>
										Push notifications are not available yet. To get alerts
										about tasks on this {computer}, open{" "}
										<Link href={settingsPagePath("this-mac")}>
											This {Computer}
										</Link>
										.
									</>
								) : (
									`Push notifications are not available yet. The Tedix desktop app can alert you about tasks on your ${computer}.`
								)
							) : (
								"Approvals, requests for input, and runs you started. Open chats stay quiet."
							)}
						</SectionDescription>
					</SectionHeading>
				</SectionHeader>
				{status.isPending && (
					<Text tone="secondary">Loading notification settings…</Text>
				)}
				{pushOn && (
					<SettingsRows>
						<SettingsRow
							icon={deviceState === "on" ? Bell : BellSlash}
							title="This device"
							description={deviceDescriptions[deviceState]}
						>
							{deviceState === "unknown" && (
								<Button
									size="sm"
									onClick={() => {
										setSubscriptionState("checking");
										setCheck(check + 1);
									}}
								>
									Try again
								</Button>
							)}
							{(deviceState === "on" || deviceState === "off") && (
								<Button
									icon={deviceState === "on" ? <BellSlash /> : <Bell />}
									disabled={device.isPending}
									onClick={() => device.mutate()}
									size="sm"
								>
									{deviceState === "on"
										? "Disable notifications"
										: "Enable notifications"}
								</Button>
							)}
						</SettingsRow>
						<SettingsRow
							title="Test notification"
							description={
								test.data
									? test.data.delivered > 0
										? "Sent. It should appear on your subscribed devices within seconds."
										: "No device accepted the test. Enable notifications on this device and try again."
									: "Send a notification to your subscribed devices to check delivery."
							}
						>
							<Button
								disabled={deviceState !== "on" || test.isPending}
								onClick={() => test.mutate()}
								size="sm"
							>
								Send test notification
							</Button>
						</SettingsRow>
					</SettingsRows>
				)}
				{status.isError && (
					<LoadError
						title="Push settings could not be loaded."
						error={status.error}
						onRetry={() => status.refetch()}
						retrying={status.isFetching}
					/>
				)}
				{device.error && (
					<Text role="label" tone="error">
						{errorMessage(
							device.error,
							"Notifications could not be changed for this device.",
						)}
					</Text>
				)}
				{test.error && (
					<Text role="label" tone="error">
						{errorMessage(
							test.error,
							"The test notification could not be sent.",
						)}
					</Text>
				)}
			</PageSection>
			{preferences && pushOn && (
				<MuteGroup
					name="projects"
					description="Turn off run updates for a project. Approval requests still arrive."
					items={projects}
					pages={projectPages}
					saving={mute.isPending}
					mutedIds={preferences.mutedProjectIds}
					onChange={(id, checked) =>
						mute.mutate({
							mutedProjectIds: updateIds(
								preferences.mutedProjectIds,
								id,
								checked,
							),
						})
					}
				/>
			)}
			{preferences && (
				<MuteGroup
					name="workspaces"
					description={
						pushOn
							? "Turn off run updates and unread counts for a workspace. Approval requests still arrive."
							: "Turn off unread counts for a workspace. Approval requests still show."
					}
					items={workspaces.data?.pages.flatMap((page) => page.items) ?? []}
					pages={workspaces}
					saving={mute.isPending}
					mutedIds={preferences.mutedWorkspaceIds ?? []}
					onChange={(id, checked) => {
						const until = { ...preferences.mutedWorkspaceUntil };
						delete until[id];
						mute.mutate({
							mutedProjectIds: preferences.mutedProjectIds,
							mutedWorkspaceIds: updateIds(
								preferences.mutedWorkspaceIds ?? [],
								id,
								checked,
							),
							mutedWorkspaceUntil: until,
						});
					}}
				/>
			)}
			{mute.error && (
				<Text role="label" tone="error">
					{errorMessage(
						mute.error,
						"Notification preferences could not be saved.",
					)}
				</Text>
			)}
		</>
	);
}
