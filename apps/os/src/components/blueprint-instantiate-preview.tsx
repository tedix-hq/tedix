import type {
	OsBlueprintDefinition,
	OsBlueprintPreflight,
} from "@tedix/api-contract/schemas/os-blueprint-definition";
import { starterTask } from "@tedix/api-contract/schemas/os-blueprint-starter-content";
import { Link } from "@/components/kumo/link";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { sentenceCase } from "@/lib/format";
import { EditorLabel } from "./blueprint-definition-editor";

export function BlueprintSetupCheck({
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
	tasks?: string[];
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
		documents: [
			...(requirements?.outputs ?? []).map((output) => output.title),
			...(definition.starterContent?.documents.map(({ title }) => title) ?? []),
			...(definition.starterContent ? ["Onboarding setup"] : []),
		],
		tasks: definition.starterContent?.tasks.map((task) => {
			const { title, day } = starterTask(task);
			return day ? `${title} (day ${day})` : title;
		}),
		skills: [...new Set([...carried, ...pinned])],
		steward: requirements?.steward?.tediSlug,
	};
}

export function BlueprintWillAdd({
	additions,
}: {
	additions: BlueprintAdditions;
}) {
	const groups: Array<[string, string[]]> = [
		["Apps", additions.apps],
		["Documents", additions.documents],
		["New tasks", additions.tasks ?? []],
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
						<Text
							key={label}
							role="label"
							tone="secondary"
							className="m-0 [overflow-wrap:anywhere]"
						>
							<strong className="text-kumo-strong">{label}:</strong>{" "}
							{names.join(", ")}
						</Text>
					))}
				</Surface>
			)}
		</div>
	);
}
