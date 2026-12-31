/**
 * Durable preference state for the Tedix OS shell.
 *
 * The server row is authoritative; `localStorage` stays only as the pre-paint
 * theme cache (`index.html` inlines a mirror of it, so removing it would
 * reintroduce the first-paint flash). On every successful read or write the
 * server value is pushed back through `applyOsPreferences`, so the cache can
 * never outlive the row it mirrors.
 *
 * Concurrency is the contract's: every save carries the `revision` the client
 * last read, and a lost compare-and-swap comes back as a typed `CONFLICT`. The
 * mutation deliberately does NOT auto-retry — the other tab's values are a real
 * edit, and silently replaying over them is exactly the clobber the CAS exists
 * to prevent. It refetches and surfaces the conflict instead.
 */

import type { OsUserPreferences } from "@tedix/api-contract/schemas/user-settings";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef } from "react";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { applyOsPreferences } from "@/lib/os-presentation";
import { setOrganizationTheme } from "@/lib/organization-theme";
import { setPresentationAppearance } from "@/lib/presentation-appearance";
import { osQuery } from "@/lib/os-query-options";
import { germanCopy } from "@/shared/os-copy-de";
import {
	operationalContextQueryOptions,
	userPreferencesQueryOptions,
} from "@/lib/query-options/admin";
import {
	type OsThemePreference,
	setThemePreference,
	subscribeUserThemeChange,
	useOsTheme,
} from "@/lib/theme";

export function isRevisionConflict(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		(error as { code?: unknown }).code === "CONFLICT"
	);
}

export function useOsPreferences() {
	const queryClient = useQueryClient();
	const queryOptions = userPreferencesQueryOptions();
	const query = useQuery(queryOptions);

	// Apply on arrival AND on every subsequent change, including the value a
	// refetch pulls in after another tab saved. applyOsPreferences publishes the
	// formatting snapshot so consumers rendered before this effect update too.
	const state = query.data;
	useLayoutEffect(() => {
		if (state) applyOsPreferences(state.preferences);
	}, [state]);

	const save = useMutation({
		mutationFn: (preferences: OsUserPreferences) =>
			osApi.userSettings.updatePreferences({
				preferences,
				expectedScope: query.data?.scope,
				// Read the cache, not the render: back-to-back writes must name
				// the revision the previous write just stored.
				expectedRevision:
					queryClient.getQueryData(queryOptions.queryKey)?.revision ??
					query.data?.revision ??
					0,
			}),
		onSuccess: (next) => {
			const before = query.data?.preferences.decisionCards;
			queryClient.setQueryData(queryOptions.queryKey, next);
			if (
				before?.writingStyle !== next.preferences.decisionCards?.writingStyle ||
				before?.language !== next.preferences.decisionCards?.language
			)
				void queryClient.invalidateQueries({
					queryKey: osQuery.attention.key(),
				});
		},
		onError: (error) => {
			// A conflict means the stored row moved. Pull the winner in so the
			// operator sees the values that actually survived, not their own.
			if (isRevisionConflict(error)) {
				void queryClient.invalidateQueries({
					queryKey: queryOptions.queryKey,
				});
			}
		},
	});

	return { query, save };
}

const THEME_CYCLE = {
	system: "light",
	light: "dark",
	dark: "system",
} as const;

/**
 * Shell language and theme controls, and the app-wide hydration point.
 *
 * Mounting this in the shell is what makes the durable preferences apply to
 * EVERY surface rather than only to the settings page. The cycle button applies
 * the new mode locally first so the chrome stays instant, then persists it — if
 * that write loses its compare-and-swap, the refetch pushes the surviving value
 * back through `applyOsPreferences`, so the optimistic flip corrects itself
 * instead of drifting from the row.
 */
export function useOsShellPreferences() {
	const queryClient = useQueryClient();
	const queryOptions = userPreferencesQueryOptions();
	const { query, save } = useOsPreferences();
	const { mode } = useOsTheme();
	const preferences = query.data?.preferences;
	const inFlight = useRef(false);
	const queuedTheme = useRef<OsThemePreference | null>(null);

	function persist(next: OsUserPreferences, onError?: () => void) {
		inFlight.current = true;
		save.mutate(next, {
			onSettled: (_result, error) => {
				inFlight.current = false;
				const waiting = queuedTheme.current;
				queuedTheme.current = null;
				if (error) onError?.();
				else if (waiting !== null) persistTheme(waiting);
			},
		});
	}

	function persistTheme(theme: OsThemePreference) {
		const current =
			queryClient.getQueryData(queryOptions.queryKey)?.preferences ??
			preferences;
		if (inFlight.current) {
			queuedTheme.current = theme;
			return;
		}
		if (!current || current.theme === theme) return;
		const next = { ...current, theme };
		applyOsPreferences(next);
		persist(next);
	}

	useEffect(() => {
		return subscribeUserThemeChange(persistTheme);
	});

	const setTheme = (theme: OsThemePreference) => {
		setThemePreference(theme);
		persistTheme(theme);
	};

	return {
		mode,
		preference: preferences?.theme ?? "system",
		loading: query.isLoading,
		canSetLocale: Boolean(preferences) && !save.isPending,
		setLocale(locale: string) {
			const current = queryClient.getQueryData(
				queryOptions.queryKey,
			)?.preferences;
			if (!current || inFlight.current || current.locale === locale) return;
			persist({ ...current, locale }, () => {
				toast.error(
					germanCopy(
						"Could not save your language. Try again.",
						"Die Sprache konnte nicht gespeichert werden. Versuche es erneut.",
					),
				);
			});
		},
		setTheme,
		toggleTheme: () => {
			setTheme(mode === "dark" ? "light" : "dark");
		},
		cycleTheme: () => {
			if (!preferences) return;
			setTheme(THEME_CYCLE[preferences.theme]);
		},
	} as const;
}

export function useOsOperationalContext() {
	return useQuery(operationalContextQueryOptions());
}

/** Applies the credential-scoped organization theme once for the shell. */
export function useOsOrganizationTheme(): void {
	const context = useOsOperationalContext();
	useEffect(() => {
		if (context.data) {
			setOrganizationTheme(context.data.organization.appearance);
			setPresentationAppearance(context.data.organization);
		}
		return () => setPresentationAppearance({});
	}, [context.data]);
}
