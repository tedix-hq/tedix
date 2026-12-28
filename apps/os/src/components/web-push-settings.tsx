import { Computer, computer } from "@/lib/this-computer";
import { useEffect, useState } from "react";
import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { osApi } from "@/lib/api";
import { desktopShell } from "@/lib/desktop-shell";
import { errorMessage } from "@/lib/orpc-error";
import { activeWorkspacesQueryOptions } from "@/lib/query-options/workspaces";
import { osQuery } from "@/lib/os-query-options";
import { settingsPagePath } from "@/lib/os-settings-pages";
import { projectListPagesQueryOptions } from "@/lib/query-options/projects";
import { Button } from "@/components/kumo/button";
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
	const workspaces = useQuery(activeWorkspacesQueryOptions());
	const [subscribed, setSubscribed] = useState(false);
	const supported =
		"serviceWorker" in navigator &&
		"PushManager" in window &&
		"Notification" in window;
	useEffect(() => {
		if (supported)
			void navigator.serviceWorker
				.getRegistration()
				.then(async (registration) => {
					setSubscribed(!!(await registration?.pushManager.getSubscription()));
				})
				.catch(() => undefined);
	}, [supported]);
	const device = useMutation({
		mutationFn: async () => {
			if (subscribed) {
				const registration = await navigator.serviceWorker.getRegistration();
				const subscription = await registration?.pushManager.getSubscription();
				if (subscription) {
					await osApi.webPush.unsubscribe({ endpoint: subscription.endpoint });
					await subscription.unsubscribe();
				}
				setSubscribed(false);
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
			setSubscribed(true);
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
		onSuccess: () =>
			cache.invalidateQueries({ queryKey: osQuery.webPush.getStatus.key() }),
	});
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
				{pushOn && (
					<SettingsRows>
						<SettingsRow
							title="This device"
							description={
								!supported
									? "Push is unavailable in this browser. On iPhone, open Tedix from your Home Screen."
									: subscribed
										? "Notifications are on for this browser."
										: "Enable notifications for this browser or installed app."
							}
						>
							<Button
								disabled={!supported || device.isPending}
								onClick={() => device.mutate()}
								size="sm"
							>
								{subscribed ? "Disable notifications" : "Enable notifications"}
							</Button>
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
								disabled={!subscribed || test.isPending}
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
			{projectPages.isError && !projectPages.isFetchNextPageError && (
				<LoadError
					title="Projects could not be loaded."
					error={projectPages.error}
					onRetry={() => projectPages.refetch()}
					retrying={projectPages.isFetching}
				/>
			)}
			{pushOn && projects.length > 0 && (
				<PageSection>
					<SectionHeader>
						<SectionHeading>
							<SectionTitle>Mute projects</SectionTitle>
							<SectionDescription>
								Turn off run updates for a project. Approval requests still
								arrive.
							</SectionDescription>
						</SectionHeading>
					</SectionHeader>
					<SettingsRows>
						{projects.map((project) => (
							<SettingsRow key={project.id} title={project.name}>
								<Switch
									aria-label={`Mute ${project.name}`}
									checked={
										status.data?.preferences.mutedProjectIds.includes(
											project.id,
										) ?? false
									}
									disabled={!status.data || mute.isPending}
									onCheckedChange={(checked) => {
										const ids = status.data?.preferences.mutedProjectIds ?? [];
										mute.mutate({
											mutedProjectIds: checked
												? [...new Set([...ids, project.id])]
												: ids.filter((id) => id !== project.id),
											mutedWorkspaceIds:
												status.data?.preferences.mutedWorkspaceIds ?? [],
										});
									}}
								/>
							</SettingsRow>
						))}
					</SettingsRows>
					{projectPages.isFetchNextPageError ? (
						<LoadError
							title="More projects could not be loaded."
							error={projectPages.error}
							onRetry={() => projectPages.fetchNextPage()}
							retrying={projectPages.isFetching}
						/>
					) : (
						projectPages.hasNextPage && (
							<Button
								variant="outline"
								size="sm"
								disabled={projectPages.isFetching}
								loading={projectPages.isFetchingNextPage}
								onClick={() => void projectPages.fetchNextPage()}
							>
								Show more projects
							</Button>
						)
					)}
				</PageSection>
			)}
			{workspaces.isError && (
				<LoadError
					title="Workspaces could not be loaded."
					error={workspaces.error}
					onRetry={() => workspaces.refetch()}
					retrying={workspaces.isFetching}
				/>
			)}
			{(workspaces.data?.items.length ?? 0) > 0 && (
				<PageSection>
					<SectionHeader>
						<SectionHeading>
							<SectionTitle>Mute workspaces</SectionTitle>
							<SectionDescription>
								{pushOn
									? "Turn off run updates and unread counts for a workspace. Approval requests still arrive."
									: "Turn off unread counts for a workspace. Approval requests still show."}
							</SectionDescription>
						</SectionHeading>
					</SectionHeader>
					<SettingsRows>
						{(workspaces.data?.items ?? []).map((workspace) => (
							<SettingsRow key={workspace.id} title={workspace.name}>
								<Switch
									aria-label={`Mute ${workspace.name}`}
									checked={
										status.data?.preferences.mutedWorkspaceIds?.includes(
											workspace.id,
										) ?? false
									}
									disabled={!status.data || mute.isPending}
									onCheckedChange={(checked) => {
										const ids =
											status.data?.preferences.mutedWorkspaceIds ?? [];
										mute.mutate({
											mutedProjectIds:
												status.data?.preferences.mutedProjectIds ?? [],
											mutedWorkspaceIds: checked
												? [...new Set([...ids, workspace.id])]
												: ids.filter((id) => id !== workspace.id),
											// The switch mutes with no end; a timed mute set from
											// the workspace's own menu ends with it.
											mutedWorkspaceUntil: Object.fromEntries(
												Object.entries(
													status.data?.preferences.mutedWorkspaceUntil ?? {},
												).filter(([id]) => id !== workspace.id),
											),
										});
									}}
								/>
							</SettingsRow>
						))}
					</SettingsRows>
				</PageSection>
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
