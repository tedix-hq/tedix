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
					<Label htmlFor="policy-example">Example request as JSON</Label>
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
							Give each field a name, and use each name once.
						</Text>
					) : null}
				</div>
			)}
			<Checkbox
				label="Advanced: write the request as JSON"
				checked={exampleJson}
				onCheckedChange={(checked) => {
					if (checked === true) {
						if (!exampleFieldsValid) {
							setExampleModeError(
								"Finish or remove the incomplete fields first.",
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
							"This request has numbers, lists or nested values, which only JSON can hold. Keep using JSON so they are not lost.",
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
				Add the field names the action expects, with an example value for each.
				JSON is only needed for numbers, lists or nested values.
			</Text>
			<Text as="p" role="label" tone="secondary">
				Tedix uses the example to check that the chosen connection can reach
				what you mean, and to work out which requests the rule matches.
			</Text>
		</>
	);
}
