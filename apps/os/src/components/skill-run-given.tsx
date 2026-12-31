import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { Text } from "@/components/kumo/text";
import { inputLabel } from "@/lib/skill-anatomy-labels";

type RunParams = Record<string, JsonValue> | null | undefined;

function valueText(value: unknown): string {
	if (typeof value === "string") return value;
	if (typeof value === "boolean") return value ? "Yes" : "No";
	return JSON.stringify(value);
}

/** What a run was given, on one line, so two runs in a list can be told apart. */
export function skillRunGivenLine(params: RunParams): string | null {
	const line = Object.entries(params ?? {})
		.map(([name, value]) => `${inputLabel(name)}: ${valueText(value)}`)
		.join(" · ")
		.replace(/\s+/g, " ")
		.trim();
	return line || null;
}

/** Everything a run was given, one input per line. */
export function SkillRunGiven({ params }: { params: RunParams }) {
	const entries = Object.entries(params ?? {});
	if (entries.length === 0)
		return (
			<Text role="body" tone="secondary" className="m-0">
				Nothing was given.
			</Text>
		);
	return (
		<ul className="m-0 grid list-none gap-0.5 p-0">
			{entries.map(([name, value]) => (
				<li key={name} className="min-w-0 wrap-anywhere">
					<Text as="span" role="body" tone="secondary">
						{inputLabel(name)}:{" "}
					</Text>
					<Text as="span" role="body" className="whitespace-pre-line">
						{valueText(value)}
					</Text>
				</li>
			))}
		</ul>
	);
}
