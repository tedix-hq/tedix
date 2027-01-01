import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
	ChatModelPicker,
	type PickerEffort,
} from "@/components/chat-model-picker";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import type { WorkspaceChatModelChoice } from "@tedix/api-contract/schemas/model-catalog";
import {
	ownModelName,
	runsOnOwnAi,
} from "@tedix/api-contract/schemas/model-fallback";
import { isLocalSession } from "@/lib/local-inference";
import { OWN_AI_LINK } from "@/lib/out-of-credits-links";
import { osQuery } from "@/lib/os-query-options";
import { modelCatalogQueryOptions } from "@/lib/query-options/tedis";
import {
	refForWorkspaceModelId,
	useRecentChatModels,
	workspaceModelIdForRef,
} from "@/lib/use-chat-model-preference";
import type {
	WorkspaceChatClient,
	WorkspaceChatConnection,
} from "@/lib/workspace-chat-client";

/** Load details when chat settings open. Only the workspace decides which ids it can run. */
export function WorkspaceModelPicker({
	offered,
	selectedId,
	onSelect,
	extraIds,
	onToggle,
	disabled,
	effort,
}: {
	effort?: PickerEffort;
	/** Further picks of a new chat, and Shift-click to change them. */
	extraIds?: readonly string[];
	onToggle?: (id: string) => void;
	offered: readonly WorkspaceChatModelChoice[];
	selectedId: string | undefined;
	onSelect: (id: string) => void;
	disabled: boolean;
}) {
	const catalog = useQuery({
		...modelCatalogQueryOptions(),
		staleTime: 60_000,
	});
	const details = useQuery(
		osQuery.modelCatalog.listProviderModels.queryOptions({
			input: {},
			staleTime: 5 * 60_000,
		}),
	);
	const byRef = new Map(
		catalog.data?.models.map((model) => [model.ref, model]),
	);
	const { recents } = useRecentChatModels();
	const local = isLocalSession();
	const unavailable = (catalog.data?.models ?? []).flatMap((model) =>
		!model.allowed &&
		model.selectable &&
		model.deniedBy?.filter === "provider_spend_limit" &&
		!offered.some(({ id }) => refForWorkspaceModelId(id) === model.ref)
			? [{ ...model, reason: model.deniedBy.detail }]
			: [],
	);
	const choices = offered.map(({ id, label, payer }) => {
		const entry = byRef.get(refForWorkspaceModelId(id));
		// Workers AI sends the bare @cf/ id. Keep that value even when its catalog ref is namespaced.
		return {
			...entry,
			ref: id,
			label,
			modelId: entry?.modelId ?? id,
			// Nobody pays Tedix for a copy that runs on this computer.
			...(local ? {} : { ownAi: runsOnOwnAi(id, { payer }) }),
		};
	});
	return (
		<ChatModelPicker
			models={choices}
			choices={choices}
			catalog={details.data?.models}
			unavailable={unavailable}
			recents={recents.map((ref) => workspaceModelIdForRef(ref) ?? ref)}
			defaultRef={workspaceModelIdForRef(
				catalog.data?.personChatModelRef ??
					catalog.data?.routing?.modelRef ??
					null,
			)}
			selectedRef={selectedId ?? null}
			onSelect={onSelect}
			extraRefs={extraIds}
			onToggle={onToggle}
			disabled={disabled}
			effort={effort}
			formatLabel={shortModelName}
			emptyLabel="Choose a model"
			footer={
				!local && !choices.some(({ ownAi }) => ownAi) ? (
					<span className="px-2 py-1 type-tedix-caption">
						<Link href={OWN_AI_LINK.href} variant="prose">
							{OWN_AI_LINK.label}
						</Link>
					</span>
				) : undefined
			}
		/>
	);
}

/** An old chat whose model is no longer offered says what answers now. */
export function ReplacedModelNote({
	replacedId,
	answersNow,
}: {
	replacedId: string;
	answersNow: string;
}) {
	const catalog = useQuery({
		...modelCatalogQueryOptions(),
		staleTime: 60_000,
	});
	const ref = refForWorkspaceModelId(replacedId);
	const name =
		catalog.data?.models.find((model) => model.ref === ref)?.label ??
		ownModelName(ref);
	return (
		<Text role="caption" tone="secondary" data-model-replaced>
			{`This chat used ${name}, which is no longer offered. ${answersNow} answers your next message. Change this from the model name under the message box.`}
		</Text>
	);
}

/**
 * A model's name without its provider or path, so the line under the message
 * box stays short: "Workers AI: @cf/meta/llama-4" reads "llama-4".
 */
export function shortModelName(label: string): string {
	const name = label.slice(label.lastIndexOf(": ") + 1).trim();
	return name.slice(name.lastIndexOf("/") + 1) || label;
}

/** How long a dropped connection stays silent, so a blip shows nothing. */
const RECONNECTING_NOTICE_DELAY_MS = 1_500;

/**
 * The one sign of the connection, and only after it was lost: nothing while
 * the chat first connects or moves to another conversation. An inline chip,
 * never a banner, so the layout does not jump.
 */
export function ConnectionChip({
	client,
	connection,
}: {
	client: WorkspaceChatClient | null;
	connection: WorkspaceChatConnection;
}) {
	const opened = useRef<WorkspaceChatClient | null>(null);
	if (connection.phase === "open") opened.current = client;
	const dropped =
		client !== null &&
		opened.current === client &&
		(connection.phase === "reconnecting" || connection.phase === "connecting");
	const [shown, setShown] = useState(false);
	useEffect(() => {
		if (!dropped) {
			setShown(false);
			return;
		}
		const timer = setTimeout(
			() => setShown(true),
			RECONNECTING_NOTICE_DELAY_MS,
		);
		return () => clearTimeout(timer);
	}, [dropped]);
	if (!dropped || !shown) return null;
	return (
		<span
			className="workspace-chat-connection"
			data-testid="workspace-chat-connection"
			role="status"
		>
			<span className="workspace-chat-connection-dot" aria-hidden />
			Reconnecting…
		</span>
	);
}
