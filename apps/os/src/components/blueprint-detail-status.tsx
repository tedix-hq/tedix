import type { OsBlueprintDefinition } from "@tedix/api-contract/schemas/os-blueprint-definition";
import type { OsBlueprintWithVisibility } from "@tedix/api-contract/schemas/os-blueprint-gallery";
import type { OsBlueprintStatus } from "@tedix/api-contract/schemas/os-blueprint-lineage";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Text } from "@/components/kumo/text";
import {
	formatCount,
	sentenceCase,
	useOsFormattingPreferences,
} from "@/lib/format";
import { errorMessage, isAuthorizationError } from "@/lib/orpc-error";
import { requirementsSummaryText } from "./blueprint-definition-editor";

const STATUS_VARIANTS: Record<OsBlueprintStatus, BadgeVariant> = {
	draft: "info",
	published: "success",
	archived: "secondary",
};

function blueprintStatusVariant(status: OsBlueprintStatus): BadgeVariant {
	return STATUS_VARIANTS[status];
}

/** Why a template action was refused, in plain words. */
export function templateActionRefusal(
	error: unknown,
	action:
		| "archive"
		| "restore"
		| "delete"
		| "publish"
		| "change gallery visibility for",
): string {
	if (isAuthorizationError(error))
		return `You are not allowed to ${action} this template. Ask an organization admin (permission os:admin) to do it.`;
	return errorMessage(
		error,
		`Something went wrong and we could not ${action} this template.`,
	);
}

export function BlueprintStatus({
	blueprint,
}: {
	blueprint: OsBlueprintWithVisibility;
}) {
	return (
		<Badge
			variant={blueprintStatusVariant(blueprint.status)}
			data-status={blueprint.status}
		>
			{sentenceCase(blueprint.status)}
		</Badge>
	);
}

export function DefinitionSummary({
	definition,
}: {
	definition: OsBlueprintDefinition;
}) {
	useOsFormattingPreferences();
	return (
		<Text role="label" tone="secondary" className="m-0">
			{formatCount(definition.gadgets.length)}{" "}
			{definition.gadgets.length === 1 ? "app" : "apps"} ·{" "}
			{requirementsSummaryText(definition.requirements)}
		</Text>
	);
}
