import { germanCopy } from "@/shared/os-copy-de";
import { useQuery } from "@tanstack/react-query";
import { lazy, type ReactNode, Suspense, useState } from "react";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { WorkspaceFileState } from "@tedix/api-contract/schemas/workspace-file-action";
import { sheetChanges } from "@tedix/api-contract/utils/sheet-changes";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { SheetChangeList } from "@/components/sheet-change-list";
import { appDraftFileChanges } from "@/lib/app-runtime-drafts";
import { osQuery } from "@/lib/os-query-options";
import { appRuntimeCodeQueryOptions } from "@/lib/query-options/workspace-apps";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import type { ReplyChange } from "@/lib/workspace-reply-changes";

const SavedContent = lazy(async () => ({
	default: (await import("@/components/saved-output-content"))
		.SavedOutputContentView,
}));
const ProposalDiff = lazy(async () => ({
	default: (await import("@/components/canvas-proposal-diff")).ProposalDiff,
}));
const outputHref = (id: string) => `/outputs/${encodeURIComponent(id)}`;
const appHref = (workspaceId: string, id: string) =>
	`/workspace/${encodeURIComponent(workspaceId)}?workpiece=gadget:${encodeURIComponent(id)}&pane=workpiece`;

function changeHref(change: ReplyChange, workspaceId?: string) {
	switch (change.kind) {
		case "output":
			return outputHref(change.outputId);
		case "work":
			return `/work/items/${encodeURIComponent(change.workItemId)}?tab=activity`;
		case "app_created":
		case "app_revision":
			return workspaceId ? appHref(workspaceId, change.appId) : undefined;
		case "file_action": {
			const detail = change.detail;
			if (detail?.target === "output") return outputHref(detail.item.id);
			if (detail?.target === "app")
				return appHref(detail.item.workspaceId, detail.item.id);
			return;
		}
		default:
			return;
	}
}

export function ReplyChangeTitle({
	change,
	workspaceId,
}: {
	change: ReplyChange;
	workspaceId?: string;
}) {
	const href = changeHref(change, workspaceId);
	const title = sanitizeUntrustedText(change.title);
	return href ? (
		<Link href={href} variant="record" className="min-w-0 wrap-anywhere">
			{title}
		</Link>
	) : (
		<Text role="label" className="min-w-0 wrap-anywhere">
			{title}
		</Text>
	);
}

function fileState(state: WorkspaceFileState | undefined) {
	if (!state) return germanCopy("Not recorded", "Nicht erfasst");
	return sanitizeUntrustedText(
		[
			state.name,
			state.status,
			state.folderPath,
			state.pinned ? germanCopy("Pinned", "Angeheftet") : null,
		]
			.filter(Boolean)
			.join(" · "),
	);
}

export function ReplyChangeDetails({
	change,
	workspaceId,
	action,
}: {
	change: ReplyChange;
	workspaceId?: string;
	action?: ReactNode;
}) {
	const [show, setShow] = useState(false);
	const comparable =
		change.kind === "output" || (change.kind === "app_revision" && workspaceId);
	const version = (n: number) => `Version ${n}`;
	const noFile = germanCopy("File did not exist", "Datei gab es noch nicht");
	let before = germanCopy("Not recorded", "Nicht erfasst");
	let after = germanCopy("Applied", "Angewendet");
	switch (change.kind) {
		case "output":
			before = change.revision === 1 ? noFile : version(change.revision - 1);
			after = version(change.revision);
			break;
		case "app_revision":
			before = version(change.before);
			after = version(change.after);
			break;
		case "app_created":
			before = germanCopy("App did not exist", "App gab es noch nicht");
			after = germanCopy("App created", "App angelegt");
			break;
		case "folder":
			before = change.created
				? noFile
				: germanCopy("Earlier local file", "Frühere lokale Datei");
			after = change.created
				? germanCopy("Local file created", "Lokale Datei angelegt")
				: germanCopy("Local file changed", "Lokale Datei geändert");
			break;
		case "file_action":
			before = fileState(change.detail?.before);
			after = change.detail
				? fileState(change.detail.item)
				: germanCopy("File action applied", "Dateiaktion ausgeführt");
			break;
		case "work":
			before = change.before ?? before;
			after = change.after ?? germanCopy("Task changed", "Aufgabe geändert");
			break;
	}
	return (
		<div className="grid min-w-0 gap-2">
			{/* Nothing is recorded about an outside action's state. */}
			{change.kind !== "outside" && (
				<dl className="m-0 grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 type-tedix-caption">
					<dt>{germanCopy("Before", "Vorher")}</dt>
					<dd className="m-0 wrap-anywhere">{before}</dd>
					<dt>{germanCopy("After", "Nachher")}</dt>
					<dd className="m-0 wrap-anywhere">{after}</dd>
				</dl>
			)}
			{(comparable || action) && (
				<div className="flex flex-wrap items-center gap-2">
					{action}
					{comparable && (
						<Button
							size="sm"
							variant="ghost"
							aria-expanded={show}
							onClick={() => setShow(!show)}
						>
							{show
								? germanCopy("Hide comparison", "Vergleich ausblenden")
								: germanCopy("Compare versions", "Versionen vergleichen")}
						</Button>
					)}
				</div>
			)}
			{show && change.kind === "output" && (
				<OutputComparison
					outputId={change.outputId}
					revision={change.revision}
				/>
			)}
			{show && change.kind === "app_revision" && workspaceId && (
				<AppComparison change={change} workspaceId={workspaceId} />
			)}
		</div>
	);
}

function OutputComparison({
	outputId,
	revision,
}: {
	outputId: string;
	revision: number;
}) {
	const earlier = useQuery(
		osQuery.osWorkspaces.outputs.history.queryOptions({
			input: { outputId, revision: Math.max(1, revision - 1) },
			enabled: revision > 1,
		}),
	);
	const saved = useQuery(
		osQuery.osWorkspaces.outputs.history.queryOptions({
			input: { outputId, revision },
		}),
	);
	const current = useQuery(
		osQuery.osWorkspaces.outputs.get.queryOptions({ input: { outputId } }),
	);
	const before = earlier.data?.revisions[0]?.content;
	const after = saved.data?.revisions[0]?.content;
	const latest = current.data?.currentRevision;
	const newer = latest && latest.revision > revision ? latest : undefined;
	return (
		<div className="grid min-w-0 gap-2">
			{newer && (
				<Text as="p" role="caption" tone="warning">
					{germanCopy(
						`Version ${newer.revision} is current. Undoing this change alone will keep that version.`,
						`Aktuell ist Version ${newer.revision}. Wenn du nur diese Änderung rückgängig machst, bleibt diese Version erhalten.`,
					)}
				</Text>
			)}
			{saved.isPending || (revision > 1 && earlier.isPending) ? (
				<Text as="p" role="caption" aria-live="polite">
					{germanCopy(
						"Loading saved versions…",
						"Gespeicherte Versionen werden geladen …",
					)}
				</Text>
			) : before?.kind === "sheet" && after?.kind === "sheet" ? (
				<SheetChangeList changes={sheetChanges(before, after)} />
			) : (
				<div className="grid min-w-0 gap-2 sm:grid-cols-2">
					<SavedSide
						label={germanCopy("Before", "Vorher")}
						outputId={outputId}
						content={before}
						empty={
							revision === 1
								? germanCopy("File did not exist.", "Datei gab es noch nicht.")
								: germanCopy(
										"Earlier version is unavailable.",
										"Die frühere Version ist nicht verfügbar.",
									)
						}
					/>
					<SavedSide
						label={germanCopy("After", "Nachher")}
						outputId={outputId}
						content={after}
						empty={germanCopy(
							"Saved version is unavailable.",
							"Die gespeicherte Version ist nicht verfügbar.",
						)}
					/>
				</div>
			)}
			{newer &&
				(after?.kind === "sheet" && newer.content.kind === "sheet" ? (
					<div className="grid min-w-0 gap-1">
						<Text as="p" role="label">
							{germanCopy(
								`Changes since version ${revision}`,
								`Änderungen seit Version ${revision}`,
							)}
						</Text>
						<SheetChangeList changes={sheetChanges(after, newer.content)} />
					</div>
				) : (
					<SavedSide
						label={germanCopy(
							`Current version ${newer.revision}`,
							`Aktuelle Version ${newer.revision}`,
						)}
						outputId={outputId}
						content={newer.content}
						empty={germanCopy(
							"The current version is unavailable.",
							"Die aktuelle Version ist nicht verfügbar.",
						)}
					/>
				))}
		</div>
	);
}

function SavedSide({
	label,
	outputId,
	content,
	empty,
}: {
	label: string;
	outputId: string;
	content?: OsOutputContent;
	empty: string;
}) {
	return (
		<div className="min-w-0 rounded-lg border border-kumo-line p-2">
			<Text as="p" role="label">
				{label}
			</Text>
			{content ? (
				<div className="max-h-72 min-w-0 overflow-auto">
					<Suspense
						fallback={
							<Text role="caption">
								{germanCopy("Opening version…", "Version wird geöffnet …")}
							</Text>
						}
					>
						<SavedContent outputId={outputId} content={content} />
					</Suspense>
				</div>
			) : (
				<Text as="p" role="caption">
					{empty}
				</Text>
			)}
		</div>
	);
}

function AppComparison({
	change,
	workspaceId,
}: {
	change: Extract<ReplyChange, { kind: "app_revision" }>;
	workspaceId: string;
}) {
	const before = useQuery(
		appRuntimeCodeQueryOptions(workspaceId, change.appId, change.beforeId),
	);
	const after = useQuery(
		appRuntimeCodeQueryOptions(workspaceId, change.appId, change.afterId),
	);
	const current = useQuery(
		osQuery.osAppRuntime.revisions.queryOptions({
			input: { workspaceId, gadgetId: change.appId, limit: 1 },
		}),
	);
	if (before.isPending || after.isPending)
		return (
			<Text as="p" role="caption" aria-live="polite">
				{germanCopy("Loading app versions…", "App-Versionen werden geladen …")}
			</Text>
		);
	if (!before.data?.code || !after.data?.code || !after.data.manifest)
		return (
			<Text as="p" role="caption">
				{germanCopy(
					"App versions are unavailable. Opening app code requires build access.",
					"App-Versionen sind nicht verfügbar. Für den App-Code brauchst du das Recht zum Bauen.",
				)}
			</Text>
		);
	const changes = appDraftFileChanges(
		{ manifest: before.data.manifest, files: before.data.code.files },
		{ manifest: after.data.manifest, files: after.data.code.files },
	);
	const latest = current.data?.revisions[0];
	return (
		<div className="grid min-w-0 gap-2">
			{latest && latest.id !== change.afterId && (
				<Text as="p" role="caption" tone="warning">
					{germanCopy(
						`Version ${latest.revision} is current. Undoing this change alone will keep that version.`,
						`Aktuell ist Version ${latest.revision}. Wenn du nur diese Änderung rückgängig machst, bleibt diese Version erhalten.`,
					)}
				</Text>
			)}
			{changes.length === 0 && (
				<Text as="p" role="caption">
					{germanCopy(
						"The saved app code and settings match.",
						"Der gespeicherte App-Code und die Einstellungen sind gleich.",
					)}
				</Text>
			)}
			{changes.map(({ path, before, after }) => (
				<div key={path} className="grid min-w-0 gap-1">
					<Text as="p" role="label" className="wrap-anywhere">
						{path}
					</Text>
					<Suspense
						fallback={
							<Text role="caption">
								{germanCopy("Opening comparison…", "Vergleich wird geöffnet …")}
							</Text>
						}
					>
						<ProposalDiff
							baseText={before}
							previewTextValue={after}
							baseMoved={false}
						/>
					</Suspense>
				</div>
			))}
		</div>
	);
}
