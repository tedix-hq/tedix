import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { BlueprintApplyReceipt } from "@tedix/api-contract/schemas/blueprint-provisioning";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type {
	OsBlueprintDefinition,
	OsBlueprintPreflight,
} from "@tedix/api-contract/schemas/os-blueprint-definition";
import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Link } from "@/components/kumo/link";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { formatCount } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";

type Provisioning = NonNullable<OsBlueprintDefinition["provisioning"]>;
type ParameterType = Provisioning["parameters"][string]["type"];
type ApplyRequest = {
	blueprintId: string;
	instanceKey: string;
	workspaceName: string;
	parameters: Record<string, JsonValue>;
};
type Preview = {
	requestKey: string;
	receipt: BlueprintApplyReceipt;
	preflight: OsBlueprintPreflight;
};

const KIND_LABELS: Record<
	BlueprintApplyReceipt["resources"][number]["kind"],
	[singular: string, plural: string]
> = {
	project: ["project", "projects"],
	milestone: ["milestone", "milestones"],
	work_item: ["Work Item", "Work Items"],
	dependency: ["dependency", "dependencies"],
	document: ["document", "documents"],
	schedule: ["schedule", "schedules"],
	app: ["app", "apps"],
};

/** Turns one text field into the value its declared parameter type expects. */
export function parseParameterValue(
	type: ParameterType,
	raw: string,
): { ok: true; value: JsonValue } | { ok: false; message: string } {
	const text = raw.trim();
	if (type === "string") return { ok: true, value: text };
	try {
		const value: JsonValue = JSON.parse(text);
		const actual = Array.isArray(value) ? "array" : typeof value;
		if (actual !== type)
			return { ok: false, message: `Enter a ${type} value.` };
		return { ok: true, value };
	} catch {
		return { ok: false, message: `Enter a ${type} value.` };
	}
}

/** What a plan would write, one line per kind of thing, in the plan's own order. */
export function provisioningPlanLines(receipt: BlueprintApplyReceipt) {
	const keysByKind = new Map<string, string[]>();
	for (const resource of receipt.resources) {
		keysByKind.set(resource.kind, [
			...(keysByKind.get(resource.kind) ?? []),
			resource.key,
		]);
	}
	return [...keysByKind].map(([kind, keys]) => {
		const [singular, plural] = KIND_LABELS[
			kind as keyof typeof KIND_LABELS
		] ?? [kind, kind];
		return {
			kind,
			label: `${formatCount(keys.length)} ${keys.length === 1 ? singular : plural}`,
			keys,
		};
	});
}

function PlanPreview({ preview }: { preview: Preview }) {
	const { receipt, preflight } = preview;
	const lines = provisioningPlanLines(receipt);
	const reasons = [
		...preflight.blockingReasons,
		...preflight.configurationReasons,
		...preflight.consentReasons,
	];
	return (
		<Surface
			className="grid gap-2 p-3"
			data-testid="blueprint-apply-plan"
			data-preflight-status={preflight.status}
		>
			<Text as="strong" role="label" tone="strong">
				Plan preview — nothing has been written yet
			</Text>
			{lines.length === 0 ? (
				<Text role="label" tone="secondary" className="m-0">
					Applying creates an empty workspace.
				</Text>
			) : (
				<ul className="m-0 grid gap-1 pl-4 type-tedix-body text-kumo-subtle">
					{lines.map((line) => (
						<li key={line.kind}>
							<strong className="text-kumo-strong">{line.label}</strong>:{" "}
							{line.keys.join(", ")}
						</li>
					))}
				</ul>
			)}
			{receipt.replayed && (
				<Text role="label" tone="secondary" className="m-0">
					This instance key was already applied with this plan; applying again
					returns the same workspace.
				</Text>
			)}
			{reasons.length > 0 && (
				<ul className="m-0 grid gap-1 pl-4 type-tedix-body text-kumo-subtle">
					{reasons.map((reason) => (
						<li key={reason}>{reason}</li>
					))}
				</ul>
			)}
			{!preflight.instantiateAllowed && (
				<Text role="label" tone="error" className="m-0">
					Pinned requirements need attention before this can be applied.
				</Text>
			)}
		</Surface>
	);
}

/**
 * Applies a blueprint's project, Work, document and schedule setup. The plan
 * comes from `previewApply` first; the apply call carries the previewed plan's
 * digest so a plan that changed in between is refused instead of applied.
 */
export function BlueprintProvisioningApply({
	blueprintId,
	provisioning,
}: {
	blueprintId: string;
	provisioning: Provisioning;
}) {
	const queryClient = useQueryClient();
	const [instanceKey, setInstanceKey] = useState("");
	const [workspaceName, setWorkspaceName] = useState("");
	const [rawParameters, setRawParameters] = useState<Record<string, string>>(
		{},
	);
	const [preview, setPreview] = useState<Preview | null>(null);

	const declared = Object.entries(provisioning.parameters);
	const parameters: Record<string, JsonValue> = {};
	const parameterErrors: Record<string, string> = {};
	for (const [name, definition] of declared) {
		const raw = rawParameters[name] ?? "";
		if (!raw.trim()) {
			if (definition.required) parameterErrors[name] = "Required.";
			continue;
		}
		const parsed = parseParameterValue(definition.type, raw);
		if (parsed.ok) parameters[name] = parsed.value;
		else parameterErrors[name] = parsed.message;
	}
	const request: ApplyRequest = {
		blueprintId,
		instanceKey: instanceKey.trim(),
		workspaceName: workspaceName.trim(),
		parameters,
	};
	const requestKey = JSON.stringify(request);
	const complete =
		request.instanceKey.length > 0 &&
		request.workspaceName.length > 0 &&
		Object.keys(parameterErrors).length === 0;
	const currentPreview = preview?.requestKey === requestKey ? preview : null;

	const previewPlan = useMutation({
		mutationFn: async () => {
			const result = await osApi.osWorkspaces.blueprints.previewApply(request);
			return {
				requestKey,
				receipt: result.receipt,
				preflight: result.preflight,
			};
		},
		onSuccess: setPreview,
	});
	const apply = useMutation({
		mutationFn: (plan: Preview) =>
			osApi.osWorkspaces.blueprints.apply({
				...request,
				expectedPlanSha256: plan.receipt.planSha256,
			}),
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.workspaces(),
			});
		},
	});

	const edit = (change: () => void) => {
		change();
		previewPlan.reset();
		apply.reset();
	};

	return (
		<form
			className="grid gap-3"
			onSubmit={(event) => {
				event.preventDefault();
				if (complete) previewPlan.mutate();
			}}
		>
			<div className="flex flex-wrap items-start gap-2">
				<Input
					label="Instance key"
					value={instanceKey}
					onChange={(event) => edit(() => setInstanceKey(event.target.value))}
				/>
				<Input
					label="Workspace name"
					value={workspaceName}
					onChange={(event) => edit(() => setWorkspaceName(event.target.value))}
				/>
				{declared.map(([name, definition]) => (
					<Input
						key={name}
						label={`${name} (${definition.type})`}
						value={rawParameters[name] ?? ""}
						onChange={(event) =>
							edit(() =>
								setRawParameters((current) => ({
									...current,
									[name]: event.target.value,
								})),
							)
						}
					/>
				))}
			</div>
			{Object.entries(parameterErrors).map(([name, message]) =>
				(rawParameters[name] ?? "").trim() ? (
					<Text key={name} role="label" tone="error" className="m-0">
						{name}: {message}
					</Text>
				) : null,
			)}
			<div className="flex flex-wrap items-center gap-2">
				<Button
					size="sm"
					type="submit"
					variant="outline"
					disabled={!complete || previewPlan.isPending}
					loading={previewPlan.isPending}
				>
					{previewPlan.isPending ? "Previewing…" : "Preview plan"}
				</Button>
				{currentPreview && !apply.isSuccess && (
					<Button
						size="sm"
						type="button"
						disabled={
							!currentPreview.preflight.instantiateAllowed || apply.isPending
						}
						loading={apply.isPending}
						onClick={() => apply.mutate(currentPreview)}
					>
						{apply.isPending ? "Applying…" : "Apply plan"}
					</Button>
				)}
			</div>
			{previewPlan.isError && (
				<Alert variant="destructive">
					<AlertTitle>Couldn't preview the plan</AlertTitle>
					<AlertDescription>{errorMessage(previewPlan.error)}</AlertDescription>
				</Alert>
			)}
			{currentPreview && <PlanPreview preview={currentPreview} />}
			{apply.isError && (
				<Alert variant="destructive">
					<AlertTitle>Couldn't apply the plan</AlertTitle>
					<AlertDescription>{errorMessage(apply.error)}</AlertDescription>
				</Alert>
			)}
			{apply.isSuccess && (
				<div className="grid gap-1" role="status">
					<Text role="label" tone="secondary" className="m-0">
						Applied the plan to workspace {apply.data.receipt.workspaceId}.
					</Text>
					<Link
						href={`/workspace/${apply.data.receipt.workspaceId}`}
						className="w-fit"
					>
						Open workspace
					</Link>
				</div>
			)}
		</form>
	);
}
