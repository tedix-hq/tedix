import { Button } from "@/components/kumo/button";
import { CodeBlock } from "@/components/kumo/code";
import { Label } from "@/components/kumo/label";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import {
	ExampleRuleFields,
	type FieldChoices,
} from "@/components/tenant-tool-policy-example-rule";
import type { PreparedTenantToolPolicy } from "@/components/tenant-tool-policy-prepare";

/** Shows a prepared review and collects the rule conditions and outcome to save. */
export function TenantToolPolicyReview({
	prepared,
	machineProofs,
	profileId,
	machineProofId,
	machineConfirmationId,
	setMachineConfirmationId,
	advanced,
	setAdvanced,
	schema,
	setSchema,
	example,
	fieldChoices,
	setFieldChoices,
	rulePreview,
	rulePreviewError,
	disposition,
	setDisposition,
	save,
	saving,
}: {
	prepared: PreparedTenantToolPolicy;
	machineProofs: Array<{
		id: string;
		profileId: string;
		principalId: string;
		sessionId: string;
		clientRecordId: string;
	}>;
	profileId: string;
	machineProofId: string;
	machineConfirmationId: string;
	setMachineConfirmationId: (id: string) => void;
	advanced: boolean;
	setAdvanced: (advanced: boolean) => void;
	schema: string;
	setSchema: (schema: string) => void;
	example: unknown;
	fieldChoices: FieldChoices;
	setFieldChoices: (choices: FieldChoices) => void;
	rulePreview: unknown;
	rulePreviewError: string;
	disposition: "allow" | "ask" | "deny";
	setDisposition: (disposition: "allow" | "ask" | "deny") => void;
	save: () => void;
	saving: boolean;
}) {
	const preparedMachine =
		prepared.descriptor.kind === "machine" ? prepared.descriptor : null;
	const preparedMount = prepared.descriptor.mount;
	return (
		<div className="grid gap-2">
			{preparedMachine ? (
				<>
					<Label>Second machine verification</Label>
					<Select
						value={machineConfirmationId || "none"}
						onValueChange={(next) =>
							setMachineConfirmationId(next === "none" ? "" : (next ?? ""))
						}
					>
						<SelectTrigger aria-label="Second machine verification">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="none">Choose a fresh verification</SelectItem>
							{machineProofs
								.filter(
									(item) =>
										item.id !== machineProofId &&
										item.profileId === profileId &&
										item.principalId === preparedMachine.subject.principalId &&
										(preparedMachine.subject.scope === "principal" ||
											(item.sessionId === preparedMachine.subject.sessionId &&
												item.clientRecordId ===
													preparedMachine.subject.clientRecordId)),
								)
								.map((item) => (
									<SelectItem key={item.id} value={item.id}>
										Machine {item.principalId}, session {item.sessionId}
									</SelectItem>
								))}
						</SelectContent>
					</Select>
				</>
			) : null}
			<Text as="p" weight="semibold">
				Review the action and account
			</Text>
			<Text as="p" role="label" tone="secondary">
				This rule covers the action {preparedMount.mountedToolId}
				{"providerId" in preparedMount
					? ` in ${preparedMount.providerId}`
					: ", which runs inside Tedix"}
				.
			</Text>
			{prepared.descriptor.kind === "profile" ? (
				<Text as="p" role="label" tone="secondary">
					{"credentialSummary" in prepared && prepared.credentialSummary
						? prepared.credentialSummary.scope === "user"
							? "The verified connection is your personal connection."
							: "The verified connection belongs to the organization."
						: "Tedix could not tell whose connection this is."}{" "}
					The workspace name is not shown here, so check that the example points
					at the right workspace and item before you save.
				</Text>
			) : null}
			{prepared.descriptor.kind === "native_rpc" ? (
				<Text as="p" role="label" tone="secondary">
					Later verified sessions of this machine can use this rule when their
					own permissions allow.
				</Text>
			) : null}
			<Collapsible>
				<CollapsibleDefaultTrigger>Advanced</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<Text as="p" role="caption" tone="secondary">
						{"providerId" in preparedMount
							? `Operation: ${preparedMount.upstreamOperation}. Connection ID: ${preparedMount.connectionInstanceId ?? "the verified account"}.`
							: `Internal operation: ${preparedMount.endpoint}.`}
						{"credentialSummary" in prepared &&
						prepared.credentialSummary?.connectionInstanceId
							? ` Verified connection ID: ${prepared.credentialSummary.connectionInstanceId}.`
							: ""}
						{prepared.descriptor.kind === "native_rpc"
							? ` Machine ID: ${prepared.descriptor.subject.principalId}.`
							: ""}
					</Text>
				</CollapsibleDefaultContent>
			</Collapsible>
			<Label className="flex items-center gap-2">
				<Switch checked={advanced} onCheckedChange={setAdvanced} /> Advanced:
				write the rules as JSON
			</Label>
			{advanced ? (
				<>
					<Label htmlFor="policy-schema">Rules as JSON, checked in order</Label>
					<Textarea
						id="policy-schema"
						value={schema}
						onChange={(event) => setSchema(event.target.value)}
						rows={6}
					/>
				</>
			) : (
				<>
					<Text as="p" role="label" tone="secondary">
						Choose which fields from the example a request may or must have. A
						value must match the example exactly unless you allow any text. A
						list must be as long as the one in the example. A request with any
						other field does not match.
					</Text>
					{rulePreviewError ? (
						<Text as="p" role="label" tone="error">
							{rulePreviewError}
						</Text>
					) : (
						<>
							<ExampleRuleFields
								value={example}
								choices={fieldChoices}
								onChange={setFieldChoices}
							/>
							<Collapsible>
								<CollapsibleDefaultTrigger>
									Advanced: show the conditions as JSON
								</CollapsibleDefaultTrigger>
								<CollapsibleDefaultContent>
									<CodeBlock
										code={JSON.stringify(rulePreview, null, 2)}
										lang="json"
									/>
								</CollapsibleDefaultContent>
							</Collapsible>
						</>
					)}
				</>
			)}
			{!advanced ? (
				<Select
					value={disposition}
					onValueChange={(next) => {
						if (next === "allow" || next === "ask" || next === "deny")
							setDisposition(next);
					}}
				>
					<SelectTrigger aria-label="When this rule matches">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="allow">Allow automatically</SelectItem>
						<SelectItem value="ask">Ask a person</SelectItem>
						<SelectItem value="deny">Deny</SelectItem>
					</SelectContent>
				</Select>
			) : null}
			<Text as="p" role="label" tone="secondary">
				When several rules match a request, deny wins, then ask, then allow. A
				request that matches no rule asks a person. Other safeguards still
				apply.
			</Text>
			<Button size="sm" onClick={save} disabled={saving}>
				Save rule
			</Button>
		</div>
	);
}
