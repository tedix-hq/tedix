import { useEffect, useMemo, useRef, useState } from "react";
import { useSeen } from "@/lib/use-seen";
import { APP_RUNTIME_ENTRY } from "@tedix/api-contract/schemas/os-app-runtime";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { OsAppStarterApp } from "@tedix/api-contract/utils/os-app-starter";
import { AppRuntimeFrame } from "@/components/app-runtime-frame";
import { CatalogSurfaceApp } from "@/components/catalog-surface-app";
import { Text } from "@/components/kumo/text";
import { appRuntimeContextFromManifest } from "@/lib/app-runtime-context";
import {
	appStarterSample,
	appStarterSampleSheet,
} from "@/lib/app-starter-sample";
import { buildAppRuntimeDocument } from "@/lib/build-app-runtime-document";
import type { AppRuntimeHostResult } from "@/lib/app-runtime-protocol";
import {
	starterCatalogSurface,
	starterSampleRows,
	starterSampleSheet,
	starterSlotColumns,
} from "@tedix/api-contract/utils/os-app-starter-columns";
import { useOsTheme } from "@/lib/theme";

/** The width a starter is laid out at before it is scaled into its card. */
const PREVIEW_WIDTH = 960;

/**
 * A starter drawn as it will look once added, scaled down and not
 * interactive. It reads made-up rows under the starter's own column headers,
 * never the workspace's sheets: a shared starter's code runs here before
 * anyone has chosen to add it.
 */
export function AppStarterPreview({ app }: { app: OsAppStarterApp }) {
	const box = useRef<HTMLDivElement>(null);
	const [scale, setScale] = useState(0);
	const sample = useMemo(() => appStarterSample(app.files), [app.files]);
	const width = sample ? 640 : PREVIEW_WIDTH;
	// Starters further down the gallery start only when scrolled near.
	const seen = useSeen(box, "200px");
	useEffect(() => {
		const node = box.current;
		if (!node || typeof ResizeObserver === "undefined") return;
		const sizes = new ResizeObserver(([entry]) => {
			if (entry) setScale(entry.contentRect.width / width);
		});
		sizes.observe(node);
		return () => sizes.disconnect();
	}, [width]);
	const mode = useOsTheme().mode;
	const surface = useMemo(() => starterCatalogSurface(app.manifest), [app]);
	const columns = useMemo(() => starterSlotColumns(app.manifest), [app]);
	const sampleRows = useMemo(() => {
		const today = new Date();
		return Object.fromEntries(
			Object.entries(surface?.dataSources ?? {}).map(([source, { slot }]) => [
				source,
				starterSampleRows(columns.get(slot) ?? [], today),
			]),
		);
	}, [surface, columns]);
	const runtime = useMemo(() => {
		if (app.manifest.entry !== APP_RUNTIME_ENTRY || !app.files) return null;
		try {
			const html = buildAppRuntimeDocument(app.files);
			// View only: the app has no server and no storage until it is added.
			const context = appRuntimeContextFromManifest(app.manifest, {
				workspaceId: "preview",
				gadget: { id: "preview", name: app.name, revision: 1 },
				role: "viewer",
			});
			const today = new Date();
			return {
				html,
				onCall: async (
					method: unknown,
					args: unknown,
				): Promise<AppRuntimeHostResult> => {
					if (method === "context")
						return {
							ok: true,
							value: {
								...context,
								settings: { ...context.settings, ...sample?.settings },
							},
						};
					if (
						method === "members.activePeople" &&
						sample?.people &&
						app.manifest.capabilities.includes("members.activePeople")
					)
						return { ok: true, value: sample.people };
					if (
						method === "app.call" &&
						isRecord(args) &&
						typeof args.method === "string" &&
						sample?.reads &&
						Object.hasOwn(sample.reads, args.method) &&
						app.manifest.operations?.some(
							(operation) =>
								operation.name === args.method && operation.effect === "read",
						)
					)
						return { ok: true, value: sample.reads[args.method] };
					if (
						(method === "outputs.read" || method === "outputs.readRevision") &&
						isRecord(args) &&
						typeof args.slot === "string" &&
						context.grants.some(
							(grant) =>
								grant.slot === args.slot &&
								grant.operations.includes("outputs.read"),
						)
					) {
						const sheet =
							sample?.sheets && Object.hasOwn(sample.sheets, args.slot)
								? sample.sheets[args.slot]
								: undefined;
						const content = sheet
							? appStarterSampleSheet(sheet)
							: starterSampleSheet(columns.get(args.slot) ?? [], today);
						return {
							ok: true,
							value:
								method === "outputs.read"
									? content
									: {
											revision: { id: "preview", revision: 1, content },
										},
						};
					}
					return { ok: false, error: "not_permitted" };
				},
			};
		} catch {
			// Source that does not build has no preview; adding it reports why.
			return null;
		}
	}, [app, columns, sample]);

	const drawn = surface ? (
		<CatalogSurfaceApp
			config={surface}
			colorMode={mode}
			sampleRows={sampleRows}
		/>
	) : runtime ? (
		<AppRuntimeFrame
			html={runtime.html}
			title={`${app.name} preview`}
			onCall={runtime.onCall}
		/>
	) : null;
	return (
		<div className="grid gap-1">
			<div
				ref={box}
				data-app-starter-preview={drawn ? "drawn" : "none"}
				aria-hidden
				inert
				className="relative aspect-[16/10] overflow-hidden rounded-lg border border-kumo-line bg-kumo-canvas select-none"
			>
				{drawn && seen && scale > 0 ? (
					<div
						style={{
							width,
							transform: `scale(${scale})`,
							transformOrigin: "top left",
						}}
					>
						{drawn}
					</div>
				) : null}
			</div>
			<Text as="p" role="caption" tone="secondary" className="m-0">
				{drawn
					? "Read-only preview with sample data"
					: "No preview for this app"}
			</Text>
			{sample && (
				<Text as="p" role="body" className="m-0">
					{sample.firstStep}
				</Text>
			)}
		</div>
	);
}
