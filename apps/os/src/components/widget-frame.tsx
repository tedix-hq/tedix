import { useGadgetResult } from "./use-gadget-timing";
import {
	callWidgetTool,
	createWidgetAppBridge,
	toWidgetToolResult,
	type WidgetModelContextUpdate,
} from "./widget-app-bridge";
import type { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import { WidgetAppFrame } from "./widget-app-frame";
import { loadWidgetResource, type WidgetResource } from "./widget-resource";
import { embedWidgetToolData } from "./widget-tool-data";
import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import type { ReactNode } from "react";
import {
	Component,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { LoadingArea } from "@/components/loading-area";
import { Text } from "@/components/kumo/text";
import { reportOsIssue } from "@/lib/error-reporting/install";
import { errorMessage } from "@/lib/orpc-error";
import {
	readAppRuntimeTheme,
	watchAppRuntimeTheme,
} from "@/lib/app-runtime-theme";
import { useOsTheme } from "@/lib/theme";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	WIDGET_HOST_BRAND_CONTEXT,
	type WidgetHostBrand,
} from "@tedix/design-tokens/widget";
import { widgetSandboxUrl } from "@/lib/widget-sandbox-url";

/**
 * Keep the outer static sandbox proxy opaque to widget content. The proxy owns
 * the trusted OS origin; the inner guest receives this exact, smaller grant.
 */
const WIDGET_SANDBOX_PERMISSIONS = "allow-scripts allow-forms";
const WIDGET_LOAD_ERROR = "The widget could not be loaded.";

export interface WidgetFrameProps {
	appSlug: string;
	resourceUri: string;
	toolInput?: unknown;
	toolResult?: unknown;
	title?: string;
	layout?: "content" | "fill";
	/** Light/dark mode scoped to this widget frame, independent of the OS shell. */
	colorMode?: "light" | "dark";
	/**
	 * Latest widget-state snapshot (`ui/update-model-context`) from the guest.
	 * The host acknowledges every update either way; embedders that want the
	 * data (e.g. to persist gadget state) observe it here.
	 */
	onModelContextUpdate?: (params: WidgetModelContextUpdate) => void;
	/** A user-initiated widget follow-up for the surrounding Workspace chat. */
	onFollowUp?: (message: string) => void;
	/** Shown in place of the warning card when the view cannot be loaded. */
	unavailable?: ReactNode;
}

type MountState =
	| { status: "loading" }
	| ({ status: "ready" } & WidgetResource)
	| { status: "unavailable"; reason: string };

function WidgetFallback({
	reason,
	title,
	unavailable,
	onRetry,
}: {
	reason: string;
	title?: string;
	unavailable?: ReactNode;
	onRetry: () => void;
}) {
	useGadgetResult("load");
	if (unavailable != null) {
		return (
			<div className="flex flex-wrap items-center gap-2">
				{unavailable}
				<Button type="button" variant="secondary" size="sm" onClick={onRetry}>
					Try again
				</Button>
			</div>
		);
	}
	return (
		<LoadError
			title={title ? `${title} is unavailable` : "Widget unavailable"}
			help={reason}
			onRetry={onRetry}
		/>
	);
}

interface BoundaryProps {
	children: ReactNode;
	fallback: (onRetry: () => void) => ReactNode;
}

/**
 * One broken widget must not take down the page: renderer failures are
 * contained per mount and replaced with the honest fallback
 * (docs/engineering/mcp/apps.md ship checklist, item 10).
 */
class WidgetErrorBoundary extends Component<
	BoundaryProps,
	{ failed: boolean }
> {
	state = { failed: false };

	static getDerivedStateFromError(): { failed: boolean } {
		return { failed: true };
	}

	componentDidCatch(error: Error): void {
		reportOsIssue("widget.renderer", error, {
			handled: true,
			captureMechanism: "react",
		});
	}

	render(): ReactNode {
		return this.state.failed
			? this.props.fallback(() => this.setState({ failed: false }))
			: this.props.children;
	}
}

function WidgetFrameInner({
	appSlug,
	resourceUri,
	toolInput,
	toolResult,
	title,
	layout,
	colorMode,
	onModelContextUpdate,
	onFollowUp,
	unavailable,
}: WidgetFrameProps) {
	const [mount, setMount] = useState<MountState>({ status: "loading" });
	const [retryKey, setRetryKey] = useState(0);

	// Keep result identity stable when only host context changes.
	const sdkToolResult = useMemo(
		() => toWidgetToolResult(toolResult),
		[toolResult],
	);

	const { mode: resolvedMode } = useOsTheme();
	const themeMode = colorMode ?? resolvedMode;
	const [hostContext, setHostContext] = useState<McpUiHostContext>(() => ({
		theme: themeMode,
	}));
	useEffect(() => {
		const sync = () => {
			const { tokens } = readAppRuntimeTheme(
				document.documentElement,
				themeMode,
			);
			const brand: WidgetHostBrand = {
				primary: tokens["--tedix-primary"],
				primaryForeground: tokens["--tedix-on-primary"],
				radius: tokens["--tedix-radius"],
				font: tokens["--tedix-font"],
			};
			const context = { theme: themeMode, [WIDGET_HOST_BRAND_CONTEXT]: brand };
			setHostContext((previous) =>
				JSON.stringify(previous) === JSON.stringify(context)
					? previous
					: context,
			);
		};
		sync();
		return watchAppRuntimeTheme(sync);
	}, [themeMode]);

	const handleCallTool = useCallback<NonNullable<AppBridge["oncalltool"]>>(
		(params, extra) => callWidgetTool(appSlug, params, extra.mcpReq.signal),
		[appSlug],
	);

	// Ref-backed so a new listener identity never tears down the bridge (the
	// same pattern as hostContext above).
	const modelContextListener = useRef(onModelContextUpdate);
	modelContextListener.current = onModelContextUpdate;
	const followUpListener = useRef(onFollowUp);
	followUpListener.current = onFollowUp;
	const handleUpdateModelContext = useCallback<
		NonNullable<AppBridge["onupdatemodelcontext"]>
	>(async (params) => {
		modelContextListener.current?.(params);
		return {};
	}, []);

	const handleMessage = useCallback<NonNullable<AppBridge["onmessage"]>>(
		async ({ role, content }) => {
			if (role !== "user" || content.some((item) => item.type !== "text"))
				return { isError: true };
			const message = content
				.flatMap((item) => (item.type === "text" ? [item.text] : []))
				.join("\n")
				.trim();
			if (!message || message.length > 20_000 || !followUpListener.current)
				return { isError: true };
			followUpListener.current(message);
			return {};
		},
		[],
	);

	// Each frame effect owns a fresh bridge; initial context participates in
	// initialize and later updates wait for the guest initialized notification.
	const permissionsKey =
		mount.status === "ready" ? JSON.stringify(mount.permissions ?? {}) : "";
	const createBridge = useCallback(
		(context: McpUiHostContext) =>
			createWidgetAppBridge(
				handleCallTool,
				handleUpdateModelContext,
				context,
				mount.status === "ready" ? mount.permissions : undefined,
				handleMessage,
			),
		// The bridge must be replaced when its immutable initialize capabilities
		// change. Theme updates continue through setHostContext after initialize.
		[handleCallTool, handleUpdateModelContext, permissionsKey, handleMessage],
	);

	useEffect(() => {
		const controller = new AbortController();
		let alive = true;
		setMount({ status: "loading" });
		(async () => {
			try {
				const resource = await loadWidgetResource(
					appSlug,
					resourceUri,
					controller.signal,
				);
				if (!alive) return;
				setMount({ status: "ready", ...resource });
			} catch (error) {
				if (!alive || controller.signal.aborted) return;
				setMount({
					status: "unavailable",
					reason: errorMessage(error, WIDGET_LOAD_ERROR),
				});
			}
		})();
		return () => {
			alive = false;
			controller.abort();
		};
	}, [appSlug, resourceUri, retryKey]);

	// Re-created only when the extracted CSP changes; AppFrame keys its
	// sandbox iframe on this object, so it must stay referentially stable.
	const sandbox = useMemo(
		() => ({
			url: widgetSandboxUrl(
				mount.status === "ready" ? mount.permissions : undefined,
			),
			permissions: WIDGET_SANDBOX_PERMISSIONS,
			...(mount.status === "ready" && mount.csp ? { csp: mount.csp } : {}),
		}),
		[mount],
	);

	const handleRendererError = useCallback((error: Error) => {
		setMount((current) =>
			current.status === "ready"
				? {
						status: "unavailable",
						reason: errorMessage(error, WIDGET_LOAD_ERROR),
					}
				: current,
		);
	}, []);

	if (mount.status === "loading") {
		return <LoadingArea className="h-44" />;
	}

	if (mount.status === "unavailable") {
		return (
			<WidgetFallback
				reason={mount.reason}
				title={title}
				unavailable={unavailable}
				onRetry={() => setRetryKey((current) => current + 1)}
			/>
		);
	}

	return (
		<div
			data-slot="mcp-widget-frame"
			className="flex min-w-0 max-w-full flex-col gap-1 overflow-hidden"
			style={
				layout === "fill"
					? { flex: "1 1 0px", minHeight: 0, height: "100%" }
					: undefined
			}
		>
			{title ? (
				<Text as="span" role="label" tone="secondary" weight="medium" truncate>
					{title}
				</Text>
			) : null}
			<WidgetAppFrame
				html={embedWidgetToolData(mount.html, toolResult)}
				sandbox={sandbox}
				createBridge={createBridge}
				hostContext={hostContext}
				layout={layout}
				toolInput={isRecord(toolInput) ? toolInput : undefined}
				toolResult={sdkToolResult}
				onError={handleRendererError}
			/>
		</div>
	);
}

/** Governed MCP Apps widget mount with a per-widget failure boundary. */
export function WidgetFrame(props: WidgetFrameProps) {
	return (
		<WidgetErrorBoundary
			key={`${props.appSlug}:${props.resourceUri}`}
			fallback={(onRetry) => (
				<WidgetFallback
					reason={WIDGET_LOAD_ERROR}
					title={props.title}
					unavailable={props.unavailable}
					onRetry={onRetry}
				/>
			)}
		>
			<WidgetFrameInner {...props} />
		</WidgetErrorBoundary>
	);
}
