import {
	CalendarResourcePicker,
	calendarResourceSelection,
} from "./calendar-resource-picker";
import type { OsWorkspaceResourceSelection } from "@tedix/api-contract/schemas/os-workspace-resources";
import type {
	OsBlueprintDefinition,
	OsBlueprintPreflight,
} from "@tedix/api-contract/schemas/os-blueprint-definition";
import type { OsBlueprintResourceBinding } from "@tedix/api-contract/schemas/os-workspace-resources";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useForm, useStore } from "@tanstack/react-form";
import { useMemo, useState } from "react";
import { FormInput } from "@/components/forms/form-input";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { errorMessage, isConflictError } from "@/lib/orpc-error";
import { Link } from "@/components/kumo/link";
import { FormField } from "@/components/kumo/forms/form-field";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { osQuery } from "@/lib/os-query-options";
import {
	useOsFormattingPreferences,
	formatCount,
	sentenceCase,
} from "@/lib/format";
import { EditorLabel } from "./blueprint-definition-editor";

interface InstantiateSuccess {
	workspaceId: string;
	workspaceName: string;
	gadgetCount: number;
}

/** The instantiate result subset the form reports back; both blueprint verbs return it. */
interface InstantiateResult {
	workspace: { id: string; name: string };
	gadgets: unknown[];
}

function BlueprintSetupCheck({
	preflight,
}: {
	preflight: OsBlueprintPreflight;
}) {
	const title: Record<OsBlueprintPreflight["status"], string> = {
		not_configured: "No setup requirements declared",
		ready: "Ready to create",
		needs_consent: "Connections need consent after creation",
		needs_configuration: "Select the required resources",
		blocked: "Pinned requirements need attention",
	};
	const connections = preflight.requirements?.connections ?? [];
	return (
		<Surface
			className="grid gap-2 p-3"
			data-preflight-status={preflight.status}
		>
			<Text as="strong" role="label" tone="strong">
				{title[preflight.status]}
			</Text>
			<Text role="label" tone="secondary" className="m-0">
				Revision {preflight.revision} checked for this organization. Creation
				will check again before writing the workspace.
			</Text>
			{preflight.decisions.length > 0 && (
				<ul className="m-0 grid gap-1 pl-4 type-tedix-body text-kumo-subtle">
					{preflight.decisions.map((decision, index) => (
						<li key={`${decision.kind}:${decision.subject}:${index}`}>
							{sentenceCase(decision.kind.replaceAll("_", " "))}:{" "}
							{decision.subject} —{" "}
							{sentenceCase(decision.verdict.replaceAll("_", " "))}.{" "}
							{decision.reason}
						</li>
					))}
				</ul>
			)}
			{connections.length > 0 && preflight.consentReasons.length > 0 && (
				<div className="flex flex-wrap gap-3">
					{connections.some(
						(connection) => connection.tokenScope === "tenant",
					) && (
						<Link href="/admin/connections">
							Manage organization connections
						</Link>
					)}
					{connections.some(
						(connection) => connection.tokenScope === "user",
					) && (
						<Link href="/account/connections">Manage personal connections</Link>
					)}
				</div>
			)}
		</Surface>
	);
}

/** What installing a Template puts in the new workspace, by plain names. */
export interface BlueprintAdditions {
	apps: string[];
	documents: string[];
	skills: string[];
	steward?: string;
}

export function blueprintAdditionsFromDefinition(
	definition: OsBlueprintDefinition,
): BlueprintAdditions {
	const requirements = definition.requirements;
	const carried = (definition.skills ?? []).map((skill) => skill.title);
	const pinned = (requirements?.skills ?? []).map((skill) => skill.slug);
	return {
		apps: definition.gadgets.map((gadget) => gadget.name),
		documents: (requirements?.outputs ?? []).map((output) => output.title),
		skills: [...new Set([...carried, ...pinned])],
		steward: requirements?.steward?.tediSlug,
	};
}

function BlueprintWillAdd({ additions }: { additions: BlueprintAdditions }) {
	const groups: Array<[string, string[]]> = [
		["Apps", additions.apps],
		["Documents", additions.documents],
		["Skills", additions.skills],
		["Maintained by", additions.steward ? [additions.steward] : []],
	];
	const shown = groups.filter(([, names]) => names.length > 0);
	return (
		<div className="grid gap-2" data-testid="blueprint-will-add">
			<EditorLabel>What will be added</EditorLabel>
			{shown.length === 0 ? (
				<Text role="label" tone="secondary" className="m-0">
					An empty workspace. Nothing else is added.
				</Text>
			) : (
				<Surface className="grid gap-1 p-3">
					{shown.map(([label, names]) => (
						<Text key={label} role="label" tone="secondary" className="m-0">
							<strong className="text-kumo-strong">{label}:</strong>{" "}
							{names.join(", ")}
						</Text>
					))}
				</Surface>
			)}
		</div>
	);
}

/**
 * Workspace-name input plus instantiate button, shared by the own-blueprint
 * detail panel (`blueprints.instantiate`) and the Explore gallery cards
 * (`blueprints.instantiateFromGallery`) — only the request differs.
 */
export function InstantiateForm({
	request,
	blueprintId,
	revisionId,
	resourceRequirements = [],
	nameFieldLabel = "Workspace name",
	successNote,
	additions,
}: {
	request: (
		workspaceName: string,
		resourceBindings: OsBlueprintResourceBinding[],
	) => Promise<InstantiateResult>;
	blueprintId?: string;
	revisionId?: string;
	resourceRequirements?: NonNullable<
		OsBlueprintDefinition["requirements"]
	>["resources"];
	nameFieldLabel?: string;
	successNote?: string;
	additions?: BlueprintAdditions;
}) {
	useOsFormattingPreferences();
	const [success, setSuccess] = useState<InstantiateSuccess | null>(null);
	const [calendarSelections, setCalendarSelections] = useState<
		Record<
			string,
			OsWorkspaceResourceSelection & { connectionInstanceId: string }
		>
	>({});
	const defaultValues = useMemo(
		() => ({
			workspaceName: "",
			resourceSelections: {} as Record<
				string,
				{ providerResourceId: string; name: string }
			>,
		}),
		[],
	);
	const form = useForm({
		defaultValues,
		onSubmit: ({ value }) => instantiate.mutate(value),
	});
	const { workspaceName, resourceSelections } = useStore(
		form.store,
		(state) => state.values,
	);
	const bindings = (resourceRequirements ?? []).map((requirement) => ({
		slot: requirement.slot,
		selection: calendarSelections[requirement.slot] ?? {
			providerId: requirement.providerId,
			connectionScope:
				requirement.tokenScope === "user"
					? ("user" as const)
					: ("tenant" as const),
			requiredScopes: requirement.scopes,
			resourceType: requirement.resourceType,
			providerResourceId:
				resourceSelections[requirement.slot]?.providerResourceId.trim() ?? "",
			name: resourceSelections[requirement.slot]?.name.trim() ?? "",
			metadata: {},
		},
	}));
	const resourcesComplete = bindings.every(
		(binding) =>
			binding.selection.providerResourceId.length > 0 &&
			binding.selection.name.length > 0,
	);
	const preflight = useQuery({
		...osQuery.osWorkspaces.blueprints.preflight.queryOptions({
			input: {
				blueprintId: blueprintId ?? "",
				resourceBindings: bindings.filter(
					(binding) =>
						binding.selection.providerResourceId.length > 0 &&
						binding.selection.name.length > 0,
				),
			},
		}),
		enabled: Boolean(blueprintId),
		retry: false,
	});
	const currentPreflight =
		preflight.data?.preflight &&
		preflight.data.preflight.revisionId === revisionId
			? preflight.data.preflight
			: null;
	const preflightBlocksInstantiation =
		Boolean(blueprintId) &&
		(preflight.isPending ||
			(preflight.isSuccess && currentPreflight === null) ||
			(currentPreflight !== null && !currentPreflight.instantiateAllowed));

	const instantiate = useMutation({
		mutationFn: (value: {
			workspaceName: string;
			resourceSelections: Record<
				string,
				{ providerResourceId: string; name: string }
			>;
		}) => {
			const submittedBindings = (resourceRequirements ?? []).map(
				(requirement) => ({
					slot: requirement.slot,
					selection: calendarSelections[requirement.slot] ?? {
						providerId: requirement.providerId,
						connectionScope:
							requirement.tokenScope === "user"
								? ("user" as const)
								: ("tenant" as const),
						requiredScopes: requirement.scopes,
						resourceType: requirement.resourceType,
						providerResourceId:
							value.resourceSelections[
								requirement.slot
							]?.providerResourceId.trim() ?? "",
						name: value.resourceSelections[requirement.slot]?.name.trim() ?? "",
						metadata: {},
					},
				}),
			);
			return request(value.workspaceName.trim(), submittedBindings);
		},
		onSuccess: (result) => {
			setSuccess({
				workspaceId: result.workspace.id,
				workspaceName: result.workspace.name,
				gadgetCount: result.gadgets.length,
			});
			form.reset();
			setCalendarSelections({});
		},
	});

	return (
		<form
			className="grid gap-3"
			onSubmit={(event) => {
				event.preventDefault();
				event.stopPropagation();
				void form.handleSubmit();
			}}
		>
			{additions && <BlueprintWillAdd additions={additions} />}
			{blueprintId && (
				<div className="grid gap-2" aria-live="polite">
					<EditorLabel>Setup check</EditorLabel>
					{preflight.isPending && (
						<Text role="label" tone="secondary" className="m-0">
							Checking this Template against your organization…
						</Text>
					)}
					{preflight.isError && (
						<LoadError
							title="Setup check unavailable"
							error={preflight.error}
							onRetry={() => void preflight.refetch()}
							retrying={preflight.isFetching}
						/>
					)}
					{preflight.isSuccess &&
						preflight.data?.preflight &&
						!currentPreflight && (
							<Text role="label" tone="error" className="m-0">
								The Template revision changed. Reload this Template before
								creating a workspace.
							</Text>
						)}
					{currentPreflight && (
						<BlueprintSetupCheck preflight={currentPreflight} />
					)}
				</div>
			)}
			{(resourceRequirements ?? []).map((requirement) => (
				<Surface key={requirement.slot} className="grid gap-2 p-3">
					<div className="flex flex-wrap items-center gap-2">
						<EditorLabel>{requirement.label}</EditorLabel>
						<Badge variant="outline">
							{requirement.providerId} · {requirement.resourceType}
						</Badge>
					</div>
					{calendarSelections[requirement.slot] && (
						<Text as="p">
							Selected: {calendarSelections[requirement.slot]!.name}
						</Text>
					)}
					{requirement.resourceType === "calendar" ? (
						<CalendarResourcePicker
							providerId={requirement.providerId}
							tokenScope={requirement.tokenScope}
							onSelect={(choice) =>
								setCalendarSelections((current) => ({
									...current,
									[requirement.slot]: {
										...calendarResourceSelection(choice),
										requiredScopes: requirement.scopes,
									},
								}))
							}
						/>
					) : (
						<>
							{(["providerResourceId", "name"] as const).map((key) => (
								<FormField
									key={key}
									form={form}
									name={`resourceSelections.${requirement.slot}.${key}`}
									label={
										key === "providerResourceId"
											? "Provider resource ID"
											: "Display name"
									}
								>
									{(field, meta) => (
										<FormInput
											field={field}
											{...meta}
											aria-label={`${requirement.label} ${key === "providerResourceId" ? "provider resource ID" : "display name"}`}
										/>
									)}
								</FormField>
							))}
						</>
					)}
				</Surface>
			))}
			<div className="flex flex-wrap items-center gap-2">
				<FormField form={form} name="workspaceName" label={nameFieldLabel}>
					{(field, meta) => (
						<FormInput field={field} {...meta} aria-label={nameFieldLabel} />
					)}
				</FormField>
				<Button
					size="sm"
					disabled={
						!workspaceName.trim() ||
						!resourcesComplete ||
						preflightBlocksInstantiation ||
						instantiate.isPending
					}
					type="submit"
				>
					{instantiate.isPending ? "Creating…" : "Create workspace"}
				</Button>
			</div>
			{instantiate.isError &&
				(isConflictError(instantiate.error) ? (
					<Text role="label" tone="error" className="m-0">
						That workspace name is already taken — pick another.
					</Text>
				) : (
					<Alert variant="destructive">
						<AlertTitle>Couldn't create workspace</AlertTitle>
						<AlertDescription>
							{errorMessage(
								instantiate.error,
								"Could not create a workspace from this template.",
							)}
						</AlertDescription>
					</Alert>
				))}
			{success && (
				<div className="grid gap-1">
					<Text role="label" tone="secondary" className="m-0">
						Created workspace{" "}
						<strong className="text-kumo-strong">
							{success.workspaceName}
						</strong>{" "}
						({success.workspaceId}) with {formatCount(success.gadgetCount)}{" "}
						{success.gadgetCount === 1 ? "app" : "apps"}.
						{successNote ? ` ${successNote}` : ""}
					</Text>
					<Link href={`/workspace/${success.workspaceId}`} className="w-fit">
						Open workspace
					</Link>
				</div>
			)}
		</form>
	);
}
