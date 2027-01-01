import { createFileRoute } from "@tanstack/react-router";
import { SettingsPreferencesPage } from "@/components/settings-preferences-page";
import {
	userPreferencesQueryOptions,
	operationalContextQueryOptions,
} from "@/lib/query-options/admin";

export const Route = createFileRoute("/_session/_tenant/account/settings")({
	loader: ({ context }) => {
		void context.queryClient.prefetchQuery(userPreferencesQueryOptions());
		void context.queryClient.prefetchQuery(operationalContextQueryOptions());
	},
	component: SettingsPreferencesPage,
});
