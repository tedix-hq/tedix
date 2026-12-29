import { GadgetDrawn, useGadgetResult } from "./use-gadget-timing";
import {
	lazy,
	Suspense,
	useEffect,
	useMemo,
	useState,
	type ReactNode,
} from "react";
import { z } from "zod";
import { readWorkLayout } from "@tedix/api-contract/blueprints/work-layout";
import {
	workSourceManifest,
	workViewRole,
} from "@tedix/api-contract/assets/work-view-blueprint";
import { workDashboardSettings } from "@tedix/api-contract/schemas/os-work-dashboard";
import type { CatalogSurfaceConfig } from "@tedix/api-contract/schemas/os-catalog-surface";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import type {
	AppRuntimeFiles,
	AppRuntimeRole,
} from "@tedix/api-contract/schemas/os-app-runtime";
import { normalizeA2uiToCatalogSurface } from "@tedix/api-contract/utils/catalog-surface";
import { AppLoading } from "@/components/app-loading";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import type { AppRuntimeHostResult } from "@/lib/app-runtime-protocol";
import { WorkLayoutContext, WorkLayoutRegion } from "./work-layout";
import type { OsThemeMode } from "@/lib/theme";

const feedDisplay = z.strictObject({
	postsPerPage: z.number().int().min(1).max(50).optional(),
});
const deckDisplay = z.strictObject({
	cardLayout: z.enum(["compact", "full"]).optional(),
});

const workHomeOverview = () => import("./work-home-overview");
const workspaceAppRenderer = () => import("./workspace-app-renderer");
const WorkHomeOverview = lazy(() =>
	workHomeOverview().then((m) => ({ default: m.WorkHomeOverview })),
);
const WorkspaceAppRenderer = lazy(() =>
	workspaceAppRenderer().then((m) => ({ default: m.WorkspaceAppRenderer })),
);
const WorkDashboardApp = lazy(() =>
	import("./work-dashboard-app").then((m) => ({
		default: m.WorkDashboardApp,
	})),
);
const CatalogSurfaceApp = lazy(() =>
	import("./catalog-surface-app").then((m) => ({
		default: m.CatalogSurfaceApp,
	})),
);

export function useAppRuntimeSurfaces(manifest: OsGadgetManifest) {
	const [workOptions, setWorkOptions] = useState<{
		postsPerPage?: number;
		cardLayout?: "compact" | "full";
	} | null>(null);
	const [catalogSurface, setCatalogSurface] =
		useState<CatalogSurfaceConfig | null>(null);
	const workRole = workViewRole(manifest);
	const dashboard = useMemo(() => workDashboardSettings(manifest), [manifest]);
	useEffect(() => {
		// A Work app asks for these once its code runs; have them here by then.
		if (!workRole) return;
		void workspaceAppRenderer().catch(() => undefined);
		if (workRole === "feed") void workHomeOverview().catch(() => undefined);
	}, [workRole]);

	function displayCatalog(
		args: unknown,
		role: AppRuntimeRole,
	): AppRuntimeHostResult {
		if (role === "viewer") return { ok: false, error: "not_permitted" };
		try {
			const surface = normalizeA2uiToCatalogSurface(args);
			setCatalogSurface(surface);
			return { ok: true, value: null };
		} catch (error) {
			return {
				ok: false,
				error: "bad_arguments",
				detail:
					error instanceof Error ? error.message : "Invalid catalog surface",
			};
		}
	}

	function displayWork(args: unknown): AppRuntimeHostResult {
		if (dashboard) {
			if (!z.strictObject({}).safeParse(args).success)
				return { ok: false, error: "bad_arguments" };
			setWorkOptions({});
			return { ok: true, value: null };
		}
		if (!workRole) return { ok: false, error: "not_permitted" };
		const parsed = (workRole === "feed" ? feedDisplay : deckDisplay).safeParse(
			args,
		);
		if (!parsed.success) return { ok: false, error: "bad_arguments" };
		setWorkOptions(parsed.data);
		return { ok: true, value: null };
	}

	return {
		displayCatalog,
		displayWork,
		setCatalogSurface,
		usesContentLayout: Boolean(workRole || dashboard || catalogSurface),
		hostDrawsView: Boolean(workOptions || catalogSurface),
		workRole,
		workOptions,
		dashboard,
		catalogSurface,
	};
}

export function AppRuntimeSurfaces({
	manifest,
	files,
	workspaceId,
	colorMode,
	renderWork,
	surfaces: { workRole, workOptions, dashboard, catalogSurface },
}: {
	manifest: OsGadgetManifest;
	files: AppRuntimeFiles;
	workspaceId: string;
	colorMode: OsThemeMode;
	renderWork?: (manifest: OsGadgetManifest) => ReactNode;
	surfaces: ReturnType<typeof useAppRuntimeSurfaces>;
}) {
	const workManifest =
		workOptions && workRole ? workSourceManifest(manifest) : null;
	let layoutError: string | undefined;
	let workLayout;
	try {
		if (workRole) workLayout = readWorkLayout(workRole, files["layout.json"]);
	} catch (error) {
		layoutError = error instanceof Error ? error.message : "Check layout.json.";
	}
	const resolvedWork = workManifest && {
		...workManifest,
		config: {
			...workManifest.config,
			...workOptions,
			...(workManifest.config?.cardLayout
				? { cardLayout: workManifest.config.cardLayout }
				: {}),
		},
	};
	useGadgetResult(
		layoutError
			? "load"
			: resolvedWork && !catalogSurface && !dashboard
				? "none"
				: null,
	);
	const workView = catalogSurface ? (
		<Suspense fallback={<AppLoading />}>
			<GadgetDrawn />
			<CatalogSurfaceApp
				config={catalogSurface}
				workspaceId={workspaceId}
				colorMode={colorMode}
			/>
		</Suspense>
	) : dashboard ? (
		workOptions && (
			<Suspense fallback={<AppLoading />}>
				<GadgetDrawn />
				<WorkDashboardApp config={dashboard} workspaceId={workspaceId} />
			</Suspense>
		)
	) : (
		resolvedWork &&
		(renderWork ? (
			renderWork(resolvedWork)
		) : (
			<WorkspaceAppRenderer
				workspaceId={workspaceId}
				activityFeed={{ showRunningNow: false }}
				manifest={resolvedWork}
			/>
		))
	);
	return layoutError ? (
		<Alert variant="warning">
			<AlertTitle>Check the gadget layout</AlertTitle>
			<AlertDescription>{layoutError}</AlertDescription>
		</Alert>
	) : (
		<WorkLayoutContext.Provider value={workLayout ?? {}}>
			<Suspense fallback={<AppLoading />}>
				{!renderWork && workRole === "feed" && workView ? (
					<WorkHomeOverview>{workView}</WorkHomeOverview>
				) : workRole === "deck" && workView ? (
					<WorkLayoutRegion region="desk" slots={{ queue: workView }} />
				) : (
					workView
				)}
			</Suspense>
		</WorkLayoutContext.Provider>
	);
}
