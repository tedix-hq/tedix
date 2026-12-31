import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";
import { modelsForNewSelection } from "@/lib/model-selection";
import { AppRuntimeFrame } from "@/components/app-runtime-frame";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { osApi } from "@/lib/api";
import { isLocalAiUnavailable } from "@/lib/local-inference";
import { errorMessage } from "@/lib/orpc-error";
import { useOsLocale } from "@/lib/use-os-locale";
import { germanCopy } from "@/shared/os-copy-de";
import {
	computer,
	DESKTOP_SETUP_LINK,
	isPhoneOrTablet,
	latestMacDownload,
	MAC_FIRST_OPEN_NOTE,
	MAC_SETUP_LINES,
	thisComputer,
} from "@/lib/this-computer";
import { buildAppRuntimeDocument } from "@/lib/build-app-runtime-document";
import type { AppRuntimeHostResult } from "@/lib/app-runtime-protocol";
import { modelCatalogQueryOptions } from "@/lib/query-options/tedis";
import {
	operationalContextQueryOptions,
	userPreferencesQueryOptions,
	userProfileQueryOptions,
} from "@/lib/query-options/admin";
import kit from "../../../../plugins/tedix/skills/tedix-build-app/assets/ui-kit.js?raw";
import client from "@/gadgets/welcome/client.js?raw";

const html = buildAppRuntimeDocument({ "client.js": `${kit}\n${client}` });

/**
 * The first-run steps: name, model, this computer, then "You're ready".
 * The shell mounts it, and it is the only Get started dialog open at a time.
 */
export function FirstRunWelcome({
	languageSwitch,
	onDone,
}: {
	languageSwitch: ReactNode;
	onDone: () => void;
}) {
	useOsLocale();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const offline = isLocalAiUnavailable();
	// A Viewer cannot chat, choose a model or set up a computer.
	const isReadOnly = async () => {
		const context = await queryClient
			.fetchQuery(operationalContextQueryOptions())
			.catch(() => null);
		const permissions = context?.authority.permissions;
		return Boolean(
			permissions?.includes("os:read") && !permissions.includes("os:author"),
		);
	};
	const complete = useMutation({
		mutationFn: () => osApi.userProfile.completeWelcome({}),
		onSuccess: async () => {
			queryClient.setQueryData(userProfileQueryOptions().queryKey, (profile) =>
				profile ? { ...profile, welcomeCompleted: true } : profile,
			);
			onDone();
			await navigate({
				to: (await isReadOnly()) ? "/" : offline ? "/workspaces" : "/chat",
				search: {},
				replace: true,
			});
		},
	});

	const onCall = async (
		method: unknown,
		args: unknown,
	): Promise<AppRuntimeHostResult> => {
		try {
			if (method === "welcome.config") {
				const [profile, catalog, preferences, context] = await Promise.all([
					queryClient.fetchQuery(userProfileQueryOptions()),
					offline
						? null
						: queryClient
								.fetchQuery(modelCatalogQueryOptions())
								.catch(() => null),
					offline
						? null
						: queryClient
								.fetchQuery(userPreferencesQueryOptions())
								.catch(() => null),
					queryClient
						.fetchQuery(operationalContextQueryOptions())
						.catch(() => null),
				]);
				return {
					ok: true,
					value: {
						name: profile.name,
						email: profile.email,
						organization: context?.organization.name,
						offline,
						readOnly: await isReadOnly(),
						phone: isPhoneOrTablet(),
						models: modelsForNewSelection(
							catalog?.models.filter((model) => model.allowed) ?? [],
						).map((model) => ({ ref: model.ref, label: model.label })),
						modelRef: preferences?.preferences.conversationModelRef,
						computer: thisComputer(),
						computerWord: computer,
						macSetupLines: MAC_SETUP_LINES,
						macFirstOpenNote: MAC_FIRST_OPEN_NOTE,
					},
				};
			}
			if (method === "welcome.computer") {
				if (thisComputer() === "desktop-app") {
					window.location.assign(DESKTOP_SETUP_LINK);
					return { ok: true, value: { state: "opened" } };
				}
				const download = await latestMacDownload();
				const chip =
					args && typeof args === "object" && "chip" in args ? args.chip : null;
				const file =
					chip === "appleSilicon"
						? download.appleSilicon
						: chip === "intel"
							? download.intel
							: download.forThisMac;
				// The browser did not say which Mac this is: the step asks.
				if (!file) return { ok: true, value: { state: "choose" } };
				window.location.assign(file);
				return {
					ok: true,
					value: { state: "downloading", version: download.version },
				};
			}
			if (method === "welcome.profile") {
				if (
					!args ||
					typeof args !== "object" ||
					!("name" in args) ||
					typeof args.name !== "string"
				)
					return { ok: false, error: "bad_arguments" };
				const profile = await queryClient.fetchQuery(userProfileQueryOptions());
				const saved = await osApi.userProfile.updateMine({
					name: args.name,
					expectedRevision: profile.revision,
				});
				queryClient.setQueryData(userProfileQueryOptions().queryKey, saved);
				return { ok: true, value: null };
			}
			if (method === "welcome.model") {
				if (
					!args ||
					typeof args !== "object" ||
					!("ref" in args) ||
					(args.ref !== null && typeof args.ref !== "string")
				)
					return { ok: false, error: "bad_arguments" };
				const catalog = await queryClient.fetchQuery(
					modelCatalogQueryOptions(),
				);
				if (
					args.ref !== null &&
					!modelsForNewSelection(
						catalog.models.filter((model) => model.allowed),
					).some((model) => model.ref === args.ref)
				)
					return { ok: false, error: "not_permitted" };
				const current = await osApi.userSettings.getPreferences({});
				const saved = await osApi.userSettings.updatePreferences({
					expectedRevision: current.revision,
					expectedScope: current.scope,
					preferences: {
						...current.preferences,
						conversationModelRef: args.ref,
					},
				});
				queryClient.setQueryData(userPreferencesQueryOptions().queryKey, saved);
				return { ok: true, value: null };
			}
			if (method === "welcome.complete") {
				await complete.mutateAsync();
				return { ok: true, value: null };
			}
			return { ok: false, error: "unknown_method" };
		} catch (error) {
			return {
				ok: false,
				error: "host_unavailable",
				detail: errorMessage(
					error,
					germanCopy(
						"Could not save. Please try again.",
						"Die Änderung konnte nicht gespeichert werden. Versuche es erneut.",
					),
				),
			};
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !complete.isPending) complete.mutate();
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>
						{germanCopy("Welcome to Tedix", "Willkommen bei Tedix")}
					</DialogTitle>
					<DialogDescription>
						{germanCopy(
							"A platform for agents, apps, and work. A few short steps; you can skip any.",
							"Eine Plattform für Agenten, Apps und Aufgaben. Du kannst jeden der folgenden Schritte überspringen.",
						)}
					</DialogDescription>
				</DialogHeader>
				<div className="flex justify-start">{languageSwitch}</div>
				<AppRuntimeFrame
					html={html}
					title={germanCopy("Tedix welcome", "Einführung in Tedix")}
					onCall={onCall}
				/>
				{complete.isError ? (
					<p role="alert">
						{germanCopy(
							"Your welcome was not saved. Check your connection and try again.",
							"Dein Fortschritt wurde nicht gespeichert. Prüfe deine Verbindung und versuche es erneut.",
						)}
					</p>
				) : null}
			</DialogContent>
		</Dialog>
	);
}
