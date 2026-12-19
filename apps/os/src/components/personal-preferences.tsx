import { Desktop, Moon, SignOut, Sun } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
	PERSONAL_AGENT_DEFAULTS,
	PERSONAL_DEFAULT_KEYS,
	type OsUserPreferences,
} from "@tedix/api-contract/schemas/user-settings";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { SettingsRow, SettingsRows } from "@/components/kumo/settings-row";
import { SettingsSection } from "@/components/kumo/page";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { RegionalSelect } from "@/components/regional-select";
import { preferenceOrigin, saveState } from "@/components/settings-summaries";
import { userPreferencesQueryOptions } from "@/lib/query-options/admin";
import { errorMessage } from "@/lib/orpc-error";
import { useOsIdentity } from "@/lib/use-os-identity";
import { isRevisionConflict, useOsPreferences } from "@/lib/use-os-preferences";
import { OS_LOGOUT_PATH } from "@/shared/session-status";

const THEME_OPTIONS = [
	{
		value: "system",
		label: (
			<>
				<Desktop size={14} /> System
			</>
		),
	},
	{
		value: "light",
		label: (
			<>
				<Sun size={14} /> Light
			</>
		),
	},
	{
		value: "dark",
		label: (
			<>
				<Moon size={14} /> Dark
			</>
		),
	},
] as const;

const DENSITY_OPTIONS = [
	{ value: "comfortable", label: "Comfortable" },
	{ value: "compact", label: "Compact" },
] as const;

const MOTION_OPTIONS = [
	{ value: "system", label: "System" },
	{ value: "full", label: "Full" },
	{ value: "reduced", label: "Reduced" },
] as const;

const CONTRAST_OPTIONS = [
	{ value: "system", label: "System" },
	{ value: "high", label: "High" },
] as const;

/**
 * Regional options kept to a short, real list rather than the full ~800-zone
 * IANA database: the contract validates any canonical tag/zone, so this is a
 * convenience menu, not the boundary.
 */
const LOCALE_OPTIONS = [
	{ value: "en-US", label: "English (United States)" },
	{ value: "en-GB", label: "English (United Kingdom)" },
	{ value: "es-MX", label: "Español (México)" },
	{ value: "es-ES", label: "Español (España)" },
	{ value: "pt-BR", label: "Português (Brasil)" },
	{ value: "fr-FR", label: "Français (France)" },
	{ value: "de-DE", label: "Deutsch (Deutschland)" },
] as const;

const TIMEZONE_OPTIONS = [
	"America/Mexico_City",
	"America/New_York",
	"America/Chicago",
	"America/Denver",
	"America/Los_Angeles",
	"America/Sao_Paulo",
	"Europe/London",
	"Europe/Madrid",
	"Europe/Berlin",
	"Asia/Tokyo",
	"Asia/Singapore",
	"Australia/Sydney",
	"UTC",
].map((value) => ({ value, label: value }));

export function PersonalPreferences({
	localEvaluation,
	preferences: { query, save },
}: {
	localEvaluation: boolean;
	preferences: ReturnType<typeof useOsPreferences>;
}) {
	const identity = useOsIdentity();
	const queryClient = useQueryClient();
	const [draft, setDraft] = useState<OsUserPreferences | null>(null);
	// Each change saves at once. Writes run one at a time so every write names
	// the revision the previous one produced; a change made while a write is in
	// flight waits for it and replaces any earlier waiting change.
	const inFlight = useRef(false);
	const queued = useRef<OsUserPreferences | null>(null);
	const latest = useRef<OsUserPreferences | null>(null);

	// The server row is the base. While a write is in flight the person's latest
	// choice stays on screen; otherwise a refetch (including the one a conflict
	// triggers) replaces the draft with the values that actually survived.
	const serverPreferences = query.data?.preferences;
	useEffect(() => {
		if (serverPreferences)
			setDraft(
				inFlight.current && latest.current ? latest.current : serverPreferences,
			);
	}, [serverPreferences]);

	const state = saveState({
		dirty: false,
		isPending: save.isPending,
		error: save.error,
	});

	function persist(next: OsUserPreferences) {
		latest.current = next;
		if (inFlight.current) {
			queued.current = next;
			return;
		}
		inFlight.current = true;
		save.mutate(next, {
			onSettled: (_result, error) => {
				inFlight.current = false;
				const waiting = queued.current;
				queued.current = null;
				// A lost compare-and-swap is never replayed: the refetch shows the
				// winner and the person decides again.
				if (waiting && !error) persist(waiting);
				// Any other failure stored nothing, so the controls go back to the
				// stored values while the error explains what happened. Read them
				// from the cache: an earlier write in this run may have stored
				// newer values than the render that started this one saw.
				const stored = queryClient.getQueryData(
					userPreferencesQueryOptions().queryKey,
				);
				if (error && !isRevisionConflict(error) && stored)
					setDraft(stored.preferences);
			},
		});
	}

	function patch(next: Partial<OsUserPreferences>) {
		if (!draft) return;
		const updated = { ...draft, ...next };
		setDraft(updated);
		persist(updated);
	}

	return (
		<>
			{localEvaluation && (
				<Alert>
					<AlertTitle>Isolated local evaluation</AlertTitle>
					<AlertDescription>
						This preview uses sample data on this machine. Production accounts,
						secrets, and connections are separate.
					</AlertDescription>
				</Alert>
			)}

			<SettingsSection
				heading="Account"
				description="The account you are signed in with."
			>
				{query.isError && (
					<LoadError
						title="Preferences could not be loaded"
						error={query.error}
						onRetry={() => {
							void query.refetch();
						}}
						retrying={query.isFetching}
					/>
				)}
				{state === "conflict" && (
					<Alert variant="destructive">
						<AlertTitle>Someone else saved first</AlertTitle>
						<AlertDescription>
							Newer preferences have been loaded. Reapply your changes and save
							again.
						</AlertDescription>
					</Alert>
				)}
				{state === "error" && (
					<Alert variant="destructive">
						<AlertTitle>Preferences were not saved</AlertTitle>
						<AlertDescription>{errorMessage(save.error)}</AlertDescription>
					</Alert>
				)}

				<SettingsRows>
					<SettingsRow
						title={identity.name}
						description={
							localEvaluation
								? `${identity.email} · deterministic local identity, not a signed-in Tedix account`
								: identity.email || "Signed in Tedix member"
						}
					>
						<Button
							render={<a href={OS_LOGOUT_PATH} />}
							size="sm"
							variant="outline"
						>
							<SignOut size={14} />
							Sign out
						</Button>
					</SettingsRow>
				</SettingsRows>
			</SettingsSection>

			{query.isPending && <ListSkeleton rows={3} rowClassName="h-16" />}
			{draft && (
				<>
					<SettingsSection
						heading="Agent defaults"
						description="For your account in this organization. A chat choice or a stricter policy takes precedence."
					>
						<SettingsRows>
							{PERSONAL_DEFAULT_KEYS.map((key) => {
								const { title, label, description } =
									PERSONAL_AGENT_DEFAULTS[key];
								return (
									<SettingsRow
										key={key}
										title={title}
										description={description}
									>
										<SegmentedControl
											ariaLabel={title}
											compact
											options={[
												{ value: "inherit", label: "Inherit" },
												{ value: "enabled", label },
											]}
											value={draft.autonomy?.[key] ? "enabled" : "inherit"}
											onValueChange={(choice) => {
												const autonomy = { ...draft.autonomy };
												if (choice === "enabled") autonomy[key] = true;
												else delete autonomy[key];
												patch({
													autonomy: Object.keys(autonomy).length
														? autonomy
														: undefined,
												});
											}}
										/>
									</SettingsRow>
								);
							})}
						</SettingsRows>
					</SettingsSection>
					<SettingsSection
						heading="Display"
						description="How Tedix looks and moves on your devices."
					>
						<SettingsRows>
							<SettingsRow
								title="Appearance"
								description="Follow your device or choose light or dark."
							>
								<SegmentedControl<OsUserPreferences["theme"]>
									ariaLabel="Appearance"
									compact
									onValueChange={(theme) => patch({ theme })}
									options={THEME_OPTIONS}
									value={draft.theme}
								/>
							</SettingsRow>
							<SettingsRow
								title="Density"
								description="Choose how much space appears between items."
							>
								<SegmentedControl<OsUserPreferences["density"]>
									ariaLabel="Density"
									compact
									onValueChange={(density) => patch({ density })}
									options={DENSITY_OPTIONS}
									value={draft.density}
								/>
							</SettingsRow>
							<SettingsRow
								title="Motion"
								description="System follows your device’s motion preference."
							>
								<SegmentedControl<OsUserPreferences["accessibility"]["motion"]>
									ariaLabel="Motion"
									compact
									onValueChange={(motion) =>
										patch({
											accessibility: { ...draft.accessibility, motion },
										})
									}
									options={MOTION_OPTIONS}
									value={draft.accessibility.motion}
								/>
							</SettingsRow>
							<SettingsRow
								title="Contrast"
								description="Make borders and secondary text easier to see."
							>
								<SegmentedControl<
									OsUserPreferences["accessibility"]["contrast"]
								>
									ariaLabel="Contrast"
									compact
									onValueChange={(contrast) =>
										patch({
											accessibility: { ...draft.accessibility, contrast },
										})
									}
									options={CONTRAST_OPTIONS}
									value={draft.accessibility.contrast}
								/>
							</SettingsRow>
						</SettingsRows>
					</SettingsSection>
					<SettingsSection
						heading="Language and region"
						description="How dates, times and numbers are written."
					>
						<SettingsRows>
							<SettingsRow
								title="Language"
								description="Used for month names and number formatting."
							>
								<RegionalSelect
									label="Language"
									value={draft.locale}
									options={LOCALE_OPTIONS}
									onValueChange={(locale) => patch({ locale })}
								/>
							</SettingsRow>
							<SettingsRow
								title="Time zone"
								description="Used for times. Calendar dates stay the same."
							>
								<RegionalSelect
									label="Time zone"
									value={draft.timezone}
									options={TIMEZONE_OPTIONS}
									onValueChange={(timezone) => patch({ timezone })}
								/>
							</SettingsRow>
						</SettingsRows>
					</SettingsSection>
					<Text aria-live="polite" as="p" role="label" tone="secondary">
						{state === "saving"
							? "Saving…"
							: query.data
								? `Changes save automatically. ${preferenceOrigin(query.data, localEvaluation)}`
								: null}
					</Text>
				</>
			)}
		</>
	);
}
