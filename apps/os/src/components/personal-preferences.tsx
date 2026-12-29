import { SignOut } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { OsUserPreferences } from "@tedix/api-contract/schemas/user-settings";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { SettingsRow, SettingsRows } from "@/components/kumo/settings-row";
import { SettingsSection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	AgentDefaultsSection,
	DisplayPreferencesSection,
	RegionalPreferencesSection,
} from "@/components/personal-preference-sections";
import { preferenceOrigin, saveState } from "@/components/settings-summaries";
import { userPreferencesQueryOptions } from "@/lib/query-options/admin";
import { errorMessage } from "@/lib/orpc-error";
import { useOsIdentity } from "@/lib/use-os-identity";
import { isRevisionConflict, useOsPreferences } from "@/lib/use-os-preferences";
import { forgetSignedInDeviceData } from "@/lib/sign-out-cleanup";
import { OS_LOGOUT_PATH } from "@/shared/session-status";

export function PersonalPreferences({
	localEvaluation,
	preferences: { query, save },
}: {
	localEvaluation: boolean;
	preferences: ReturnType<typeof useOsPreferences>;
}) {
	const identity = useOsIdentity();
	const queryClient = useQueryClient();
	const [draft, setDraft] = useState<OsUserPreferences | null>(
		() => query.data?.preferences ?? null,
	);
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
							onClick={forgetSignedInDeviceData}
							size="sm"
							variant="outline"
						>
							<SignOut size={14} />
							Sign out
						</Button>
					</SettingsRow>
					<SettingsRow title="Name and photo">
						<Link href="/account/profile" className="inline-flex items-center">
							Edit profile
						</Link>
					</SettingsRow>
				</SettingsRows>
			</SettingsSection>

			{query.isPending && (
				<ListSkeleton
					label="Loading preferences"
					rows={10}
					rowClassName="h-16"
				/>
			)}
			{draft && (
				<>
					<DisplayPreferencesSection draft={draft} onChange={patch} />
					<RegionalPreferencesSection draft={draft} onChange={patch} />
					<AgentDefaultsSection draft={draft} onChange={patch} />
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
