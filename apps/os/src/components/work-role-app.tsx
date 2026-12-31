import { createPortal } from "react-dom";
import { DecisionToolbarSlots } from "./decision-toolbar-slots";
import { APP_RUNTIME_ENTRY } from "@tedix/api-contract/schemas/os-app-runtime";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useContext, useState } from "react";
import { ConfiguredApp } from "@/components/configured-app";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { PageAction } from "@/components/kumo/page-shell";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { WorkAppearance } from "@/components/work-appearance";
import { canvasGadgetDetailQueryOptions } from "@/lib/query-options/workspace-apps";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { germanCopy } from "@/shared/os-copy-de";
import {
	defaultWorkApps,
	useWorkApps,
	type WorkApp,
} from "@/lib/use-work-apps";
import "./feed-deck.css";

const AppRuntimePreview = lazy(() =>
	import("./app-runtime-panel").then((module) => ({
		default: module.AppRuntimePreview,
	})),
);

/**
 * The organization's Decisions or Activity app inside a Work tab. Both are
 * workspace apps an organization can change; without an installed one the
 * built-in app with its default settings is shown. A configured
 * `presentationGadgetId` shows that runtime gadget to everyone instead.
 */
export function WorkRoleApp({ role }: { role: "deck" | "feed" }) {
	const { apps, pending, failed, truncated, retry } = useWorkApps();
	const installed = apps.find((app) => app.role === role);
	const presentationGadgetId = installed?.manifest.config?.presentationGadgetId;
	if (installed && typeof presentationGadgetId === "string") {
		return (
			<PresentedWorkGadget
				key={`${installed.gadget.id}:${presentationGadgetId}`}
				installed={installed}
				presentationGadgetId={presentationGadgetId}
				role={role}
			/>
		);
	}
	return (
		<StandardWorkApp
			role={role}
			installed={installed}
			complete={!pending && !failed && !truncated}
			pending={pending}
			retry={retry}
		/>
	);
}

function StandardWorkApp({
	role,
	installed,
	complete,
	pending,
	retry,
}: {
	role: "deck" | "feed";
	installed?: WorkApp;
	complete: boolean;
	pending: boolean;
	retry: () => void;
}) {
	const fallback = defaultWorkApps[role];
	const permissions = useOsOperationalContext().data?.authority.permissions;
	const canCustomize =
		permissions?.includes("os:admin") && permissions.includes("os:author");
	const slots = useContext(DecisionToolbarSlots);
	const customize =
		canCustomize &&
		(installed ? installed.manifest.entry === fallback.entry : complete) ? (
			<WorkAppearance key={role} role={role} installed={installed} />
		) : null;
	return (
		<>
			{slots
				? slots.filters && createPortal(customize, slots.filters)
				: customize && (
						<PageAction>
							<div className="order-first">{customize}</div>
						</PageAction>
					)}
			<ConfiguredApp
				lookup={{ installed, complete, pending, retry }}
				fallback={fallback}
				failureTitle={
					role === "deck"
						? germanCopy(
								"Decisions unavailable",
								"Entscheidungen sind nicht verfügbar",
							)
						: germanCopy(
								"Updates unavailable",
								"Aktualisierungen sind nicht verfügbar",
							)
				}
			/>
		</>
	);
}

function PresentedWorkGadget({
	installed,
	presentationGadgetId,
	role,
}: {
	installed: WorkApp;
	presentationGadgetId: string;
	role: "deck" | "feed";
}) {
	const [showStandard, setShowStandard] = useState(false);
	const detail = useQuery({
		...canvasGadgetDetailQueryOptions(
			installed.gadget.workspaceId,
			presentationGadgetId,
		),
		enabled: !showStandard,
	});
	const gadget = detail.data?.gadget;
	const revision = detail.data?.currentRevision;
	const openGadgetHref = `/workspace/${encodeURIComponent(installed.gadget.workspaceId)}?workpiece=gadget:${encodeURIComponent(presentationGadgetId)}&pane=workpiece`;
	const loading = germanCopy(
		"Loading custom Work view",
		"Benutzerdefinierte Aufgabenansicht wird geladen",
	);

	return (
		<div className="grid min-w-0 gap-3" data-work-presentation={role}>
			<div
				role="group"
				aria-label={germanCopy("Choose a view", "Ansicht wählen")}
				className="flex flex-wrap items-center gap-2"
			>
				{showStandard ? (
					<Button
						variant="outline"
						size="sm"
						onClick={() => setShowStandard(false)}
					>
						{germanCopy("Show custom view", "Benutzerdefinierte Ansicht")}
					</Button>
				) : (
					<Button
						variant="outline"
						size="sm"
						onClick={() => setShowStandard(true)}
					>
						{germanCopy("Show standard view", "Standardansicht")}
					</Button>
				)}
				<Link variant="navigation" href={openGadgetHref}>
					{germanCopy("Open the app", "App öffnen")}
				</Link>
			</div>
			{showStandard ? (
				<StandardWorkApp
					role={role}
					installed={installed}
					complete
					pending={false}
					retry={() => {}}
				/>
			) : detail.isPending ? (
				<LoadingArea label={loading} />
			) : detail.isError ? (
				<div role="alert">
					<Text as="p" role="body">
						{germanCopy(
							"This custom view cannot be opened in this workspace. Show the standard view, or open the app to check who can use it.",
							"Diese benutzerdefinierte Ansicht lässt sich in diesem Arbeitsbereich nicht öffnen. Zeige die Standardansicht an oder prüfe in der App, wer sie öffnen darf.",
						)}
					</Text>
				</div>
			) : !gadget ||
			  !revision ||
			  revision.manifest.entry !== APP_RUNTIME_ENTRY ? (
				<div role="alert">
					<Text as="p" role="body">
						{germanCopy(
							"This custom view cannot be shown here. Show the standard view, or open the app to check how it is set up.",
							"Diese benutzerdefinierte Ansicht lässt sich hier nicht anzeigen. Zeige die Standardansicht an oder prüfe die Einrichtung in der App.",
						)}
					</Text>
				</div>
			) : (
				<Suspense fallback={<LoadingArea label={loading} />}>
					<AppRuntimePreview
						workspaceId={installed.gadget.workspaceId}
						gadget={gadget}
						revision={revision}
					/>
				</Suspense>
			)}
		</div>
	);
}
