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
import { LIVE_QUERY_META } from "@/lib/live-meta";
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
import { germanCopy } from "@/shared/os-copy-de";

const INITIAL_ROWS = 4;
const taskCommentKind = { type: "inbox_kind", kind: "task_comment" } as const;

function InboxNotificationSettings() {
	const cache = useQueryClient();
	const options = osQuery.workspaceUnread.resourceNews.queryOptions({
		input: taskCommentKind,
	});
	const settings = useQuery({ ...options, meta: LIVE_QUERY_META });
	const save = useMutation({
		...osQuery.workspaceUnread.setResourceNews.mutationOptions(),
		onSuccess: async (result) => {
			await cache.cancelQueries({ queryKey: options.queryKey, exact: true });
			cache.setQueryData(options.queryKey, result);
			await Promise.all([
				cache.invalidateQueries({
					queryKey: osQuery.workspaceUnread.list.key(),
				}),
				cache.invalidateQueries({
					queryKey: osQuery.workspaceUnread.summary.key(),
				}),
			]);
		},
	});
	const title = germanCopy("Inbox updates", "Meldungen im Posteingang");
	const label = germanCopy(
		"Comments on followed tasks",
		"Kommentare zu Aufgaben, denen du folgst",
	);
	return (
		<PageSection aria-label={title}>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>{title}</SectionTitle>
					<SectionDescription>
						{germanCopy(
							"Mentions, direct requests and other updates still reach you.",
							"Erwähnungen, direkte Anfragen und andere Meldungen erhältst du weiterhin.",
						)}
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{settings.data ? (
				<SettingsRows>
					<SettingsRow
						title={label}
						description={germanCopy(
							"When you turn this back on, only new comments appear.",
							"Wenn du dies wieder einschaltest, erscheinen nur neue Kommentare.",
						)}
					>
						<Switch
							aria-label={label}
							checked={settings.data.getsUpdates}
							disabled={save.isPending}
							onCheckedChange={(on) =>
								save.mutate({
									target: taskCommentKind,
									choice: on ? "default" : "mute",
								})
							}
						/>
					</SettingsRow>
				</SettingsRows>
			) : settings.isError ? (
				<LoadError
					title={germanCopy(
						"Inbox settings could not be loaded.",
						"Die Posteingangseinstellungen konnten nicht geladen werden.",
					)}
					onRetry={() => settings.refetch()}
					retrying={settings.isFetching}
				/>
			) : (
				<Text tone="secondary" role="label">
					{germanCopy(
						"Loading Inbox settings…",
						"Posteingangseinstellungen werden geladen …",
					)}
				</Text>
			)}
			{save.isError && (
				<Text role="label" tone="error" aria-live="polite">
					{germanCopy(
						"Inbox settings could not be saved. Try again.",
						"Die Posteingangseinstellungen konnten nicht gespeichert werden. Versuche es erneut.",
					)}
				</Text>
			)}
		</PageSection>
	);
}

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
	const projects = name === "projects";
	const title = projects
		? germanCopy("Projects", "Projekte")
		: germanCopy("Workspaces", "Arbeitsbereiche");
	const find = germanCopy(`Find ${name}`, `${title} suchen`);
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
					aria-label={find}
					placeholder={find}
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
					<BellSlash aria-hidden /> {germanCopy("Muted", "Stummgeschaltet")}
					{(loaded.length > 0 || (!pages.isPending && !pages.error)) &&
						` · ${loaded.filter((item) => muted.has(item.id)).length}`}
				</Button>
			</div>
			{pages.hasNextPage && (
				<Text tone="secondary" role="caption">
					{germanCopy(
						`Search and muted count cover ${loaded.length} loaded ${name}.`,
						`Suche und Anzahl der stummgeschalteten Einträge beziehen sich auf die ${loaded.length} geladenen ${title}.`,
					)}
				</Text>
			)}
			{pages.isPending && (
				<Text tone="secondary">
					{germanCopy(`Loading ${name}…`, `${title} werden geladen …`)}
				</Text>
			)}
			{matches.length > 0 ? (
				<SettingsRows>
					{matches.slice(0, limit).map((item) => (
						<SettingsRow
							key={item.id}
							title={item.name}
							icon={muted.has(item.id) ? BellSlash : Bell}
						>
							<Switch
								aria-label={germanCopy(
									`Mute ${item.name}`,
									`„${item.name}“ stummschalten`,
								)}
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
						{germanCopy(
							`No ${onlyMuted ? "muted " : ""}${name}${search.trim() ? " match your search" : ""}${pages.hasNextPage ? " in the loaded list" : ""}.`,
							`Keine${onlyMuted ? " stummgeschalteten" : ""} ${title}${search.trim() ? " entsprechen deiner Suche" : ""}${pages.hasNextPage ? " in der geladenen Liste" : ""}.`,
						)}
					</Text>
				)
			)}
			{matches.length > limit && (
				<Button
					size="sm"
					variant="outline"
					onClick={() => setLimit(limit + 10)}
				>
					{germanCopy(
						`Show more ${name} (${matches.length - limit})`,
						`Weitere ${title} anzeigen (${matches.length - limit})`,
					)}
				</Button>
			)}
			{pages.error ? (
				<LoadError
					title={germanCopy(
						`${pages.isFetchNextPageError ? `More ${name}` : title} could not be loaded.`,
						`${pages.isFetchNextPageError ? `Weitere ${title}` : title} konnten nicht geladen werden.`,
					)}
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
						{germanCopy(`Load more ${name}`, `Weitere ${title} laden`)}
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
	const deviceDescriptions = {
		unsupported: germanCopy(
			"Push is unavailable in this browser. On iPhone, open Tedix from your Home Screen.",
			"Dieser Browser unterstützt keine Push-Benachrichtigungen. Öffne Tedix auf dem iPhone vom Home-Bildschirm aus.",
		),
		checking: germanCopy("Checking this browser…", "Browser wird geprüft …"),
		unknown: germanCopy(
			"Could not check this browser.",
			"Der Browser konnte nicht geprüft werden.",
		),
		blocked: germanCopy(
			"Notifications are blocked. Allow them in your browser settings.",
			"Benachrichtigungen sind blockiert. Erlaube sie in den Browsereinstellungen.",
		),
		on: germanCopy(
			"Notifications are on for this browser.",
			"Benachrichtigungen sind in diesem Browser aktiviert.",
		),
		off: germanCopy(
			"Notifications are off for this browser.",
			"Benachrichtigungen sind in diesem Browser deaktiviert.",
		),
	};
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
					germanCopy(
						"Allow notifications in your browser or device settings to enable push.",
						"Erlaube Benachrichtigungen in den Einstellungen deines Browsers oder Geräts.",
					),
				);
			const registration = await navigator.serviceWorker.register("/sw.js", {
				scope: "/",
			});
			await navigator.serviceWorker.ready;
			const key = status.data?.publicKey;
			if (!key)
				throw new Error(
					germanCopy(
						"Push is not configured for this installation.",
						"Für diese Installation sind keine Push-Benachrichtigungen eingerichtet.",
					),
				);
			const subscription = await registration.pushManager.subscribe({
				userVisibleOnly: true,
				applicationServerKey: key,
			});
			const json = subscription.toJSON();
			if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth)
				throw new Error(
					germanCopy(
						"The browser did not provide a push subscription.",
						"Der Browser hat kein Abonnement für Push-Benachrichtigungen bereitgestellt.",
					),
				);
			const result = await osApi.webPush.subscribe({
				endpoint: json.endpoint,
				expirationTime: json.expirationTime ?? null,
				keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
			});
			if (!result.enabled) {
				await subscription.unsubscribe();
				throw new Error(
					germanCopy(
						"Push is not configured for this installation.",
						"Für diese Installation sind keine Push-Benachrichtigungen eingerichtet.",
					),
				);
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
			<InboxNotificationSettings />
			<PageSection>
				<SectionHeader>
					<SectionHeading>
						<SectionTitle>
							{germanCopy("Push notifications", "Push-Benachrichtigungen")}
						</SectionTitle>
						<SectionDescription>
							{status.isSuccess && !pushOn ? (
								desktopShell() ? (
									<>
										{germanCopy(
											`Push notifications are not available yet. To get alerts about tasks on this ${computer}, open`,
											"Push-Benachrichtigungen sind noch nicht verfügbar. Öffne für Aufgabenmeldungen auf diesem Gerät",
										)}{" "}
										<Link href={settingsPagePath("this-mac")}>
											{germanCopy(`This ${Computer}`, `„Dieser ${Computer}“`)}
										</Link>
										.
									</>
								) : (
									germanCopy(
										`Push notifications are not available yet. The Tedix desktop app can alert you about tasks on your ${computer}.`,
										"Push-Benachrichtigungen sind noch nicht verfügbar. Die Tedix-Desktop-App kann dich über Aufgaben auf deinem Computer informieren.",
									)
								)
							) : (
								germanCopy(
									"Approvals, requests for input, and runs you started. Open chats stay quiet.",
									"Freigaben, Rückfragen und Läufe, die du gestartet hast. Offene Chats bleiben stumm.",
								)
							)}
						</SectionDescription>
					</SectionHeading>
				</SectionHeader>
				{status.isPending && (
					<Text tone="secondary">
						{germanCopy(
							"Loading notification settings…",
							"Benachrichtigungseinstellungen werden geladen …",
						)}
					</Text>
				)}
				{pushOn && (
					<SettingsRows>
						<SettingsRow
							icon={deviceState === "on" ? Bell : BellSlash}
							title={germanCopy("This device", "Dieses Gerät")}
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
									{germanCopy("Try again", "Erneut versuchen")}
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
										? germanCopy(
												"Disable notifications",
												"Benachrichtigungen deaktivieren",
											)
										: germanCopy(
												"Enable notifications",
												"Benachrichtigungen aktivieren",
											)}
								</Button>
							)}
						</SettingsRow>
						<SettingsRow
							title={germanCopy("Test notification", "Testbenachrichtigung")}
							description={
								test.data
									? test.data.delivered > 0
										? germanCopy(
												"Sent. It should appear on your subscribed devices within seconds.",
												"Gesendet. Die Meldung sollte in wenigen Sekunden auf deinen angemeldeten Geräten erscheinen.",
											)
										: germanCopy(
												"No device accepted the test. Enable notifications on this device and try again.",
												"Kein Gerät hat die Testmeldung empfangen. Aktiviere Benachrichtigungen auf diesem Gerät und versuche es erneut.",
											)
									: germanCopy(
											"Send a notification to your subscribed devices to check delivery.",
											"Sende eine Meldung an deine angemeldeten Geräte, um die Zustellung zu prüfen.",
										)
							}
						>
							<Button
								disabled={deviceState !== "on" || test.isPending}
								onClick={() => test.mutate()}
								size="sm"
							>
								{germanCopy(
									"Send test notification",
									"Testbenachrichtigung senden",
								)}
							</Button>
						</SettingsRow>
					</SettingsRows>
				)}
				{status.isError && (
					<LoadError
						title={germanCopy(
							"Push settings could not be loaded.",
							"Die Push-Einstellungen konnten nicht geladen werden.",
						)}
						error={status.error}
						onRetry={() => status.refetch()}
						retrying={status.isFetching}
					/>
				)}
				{device.error && (
					<Text role="label" tone="error">
						{errorMessage(
							device.error,
							germanCopy(
								"Notifications could not be changed for this device.",
								"Benachrichtigungen für dieses Gerät konnten nicht geändert werden.",
							),
						)}
					</Text>
				)}
				{test.error && (
					<Text role="label" tone="error">
						{errorMessage(
							test.error,
							germanCopy(
								"The test notification could not be sent.",
								"Die Testbenachrichtigung konnte nicht gesendet werden.",
							),
						)}
					</Text>
				)}
			</PageSection>
			{preferences && pushOn && (
				<MuteGroup
					name="projects"
					description={germanCopy(
						"Turn off run updates for a project. Approval requests still arrive.",
						"Schalte Laufmeldungen für ein Projekt aus. Freigabeanfragen erhältst du weiterhin.",
					)}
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
							? germanCopy(
									"Turn off run updates and unread counts for a workspace. Approval requests still arrive.",
									"Schalte Laufmeldungen und die Anzeige ungelesener Meldungen für einen Arbeitsbereich aus. Freigabeanfragen erhältst du weiterhin.",
								)
							: germanCopy(
									"Turn off unread counts for a workspace. Approval requests still show.",
									"Blende die Anzahl ungelesener Meldungen für einen Arbeitsbereich aus. Freigabeanfragen bleiben sichtbar.",
								)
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
						germanCopy(
							"Notification preferences could not be saved.",
							"Die Benachrichtigungseinstellungen konnten nicht gespeichert werden.",
						),
					)}
				</Text>
			)}
		</>
	);
}
