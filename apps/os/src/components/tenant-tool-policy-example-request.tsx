import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";

export type ExampleField = { name: string; value: string };

export const exampleFieldsAreValid = (fields: ExampleField[]) =>
	fields.every((field) => field.name.trim().length > 0) &&
	new Set(fields.map((field) => field.name)).size === fields.length;

/** Example request entry as named text fields, or as raw JSON for other values. */
export function TenantToolPolicyExampleRequest({
	exampleArgs,
	exampleFields,
	exampleJson,
	exampleModeError,
	setExampleFields,
	setExampleJson,
	setExampleModeError,
	onArgsChange,
	onFieldsChange,
}: {
	exampleArgs: string;
	exampleFields: ExampleField[];
	exampleJson: boolean;
	exampleModeError: string;
	setExampleFields: (fields: ExampleField[]) => void;
	setExampleJson: (json: boolean) => void;
	setExampleModeError: (message: string) => void;
	onArgsChange: (args: string) => void;
	onFieldsChange: (fields: ExampleField[]) => void;
}) {
	const exampleFieldsValid = exampleFieldsAreValid(exampleFields);
	return (
		<>
			<Text as="p" weight="semibold">
				Example request
			</Text>
			{exampleJson ? (
				<>
					<Label htmlFor="policy-example">Request JSON</Label>
					<Textarea
						id="policy-example"
						value={exampleArgs}
						onChange={(event) => onArgsChange(event.target.value)}
						rows={3}
					/>
				</>
			) : (
				<div className="grid gap-2">
					{exampleFields.map((field, index) => (
						<div key={index} className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
							<Input
								aria-label={`Field ${index + 1} name`}
								placeholder="Field name"
								value={field.name}
								onChange={(event) =>
									onFieldsChange(
										exampleFields.map((item, i) =>
											i === index
												? { ...item, name: event.target.value }
												: item,
										),
									)
								}
							/>
							<Input
								aria-label={`Field ${index + 1} value`}
								placeholder="Example text value"
								value={field.value}
								onChange={(event) =>
									onFieldsChange(
										exampleFields.map((item, i) =>
											i === index
												? { ...item, value: event.target.value }
												: item,
										),
									)
								}
							/>
							<Button
								variant="ghost"
								size="sm"
								onClick={() =>
									onFieldsChange(exampleFields.filter((_, i) => i !== index))
								}
							>
								Remove field
							</Button>
						</div>
					))}
					<Button
						variant="ghost"
						size="sm"
						onClick={() =>
							onFieldsChange([...exampleFields, { name: "", value: "" }])
						}
					>
						Add field
					</Button>
					{!exampleFieldsValid ? (
						<Text as="p" role="label" tone="error">
							Give each field a different, non-empty name.
						</Text>
					) : null}
				</div>
			)}
			<Checkbox
				label="Enter request as JSON"
				checked={exampleJson}
				onCheckedChange={(checked) => {
					if (checked === true) {
						if (!exampleFieldsValid) {
							setExampleModeError(
								"Complete or remove the unfinished fields first.",
							);
							return;
						}
						setExampleJson(true);
						setExampleModeError("");
						return;
					}
					try {
						const parsed: unknown = JSON.parse(exampleArgs);
						if (
							!parsed ||
							typeof parsed !== "object" ||
							Array.isArray(parsed) ||
							Object.values(parsed).some((value) => typeof value !== "string")
						)
							throw new Error();
						setExampleFields(
							Object.entries(parsed).map(([name, value]) => ({
								name,
								value: value as string,
							})),
						);
						setExampleModeError("");
						setExampleJson(false);
					} catch {
						setExampleModeError(
							"This request contains non-text or nested values. Keep using JSON to preserve them.",
						);
					}
				}}
			/>
			{exampleModeError ? (
				<Text as="p" role="label" tone="error">
					{exampleModeError}
				</Text>
			) : null}
			<Text as="p" role="label" tone="secondary">
				Add field names and text values from the action. Use JSON for numbers,
				lists, or nested values.
			</Text>
			<Text as="p" role="label" tone="secondary">
				This example checks whether the selected connection can reach the
				intended resource. It also helps define which requests match.
			</Text>
		</>
	);
}
