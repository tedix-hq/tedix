import type { McpPaymentEvent } from "@tedix/api-contract/schemas/mcp-payments";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import {
	formatDateTime,
	formatMoney,
} from "@/components/admin-payments-format";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";

export function ReceiptDetails({ receipt }: { receipt: McpPaymentEvent }) {
	const budgetDecision = asRecord(receipt.budgetDecision);
	const budgetPolicy = asRecord(receipt.budgetPolicy);

	return (
		<div className="space-y-4">
			<div className="grid gap-3 sm:grid-cols-2">
				<Detail label="Receipt id" value={receipt.id} />
				<Detail label="Requirement" value={receipt.requirementId} />
				<Detail label="Tool" value={receipt.toolId} />
				<Detail
					label="Amount"
					value={formatMoney(receipt.amount, receipt.currency)}
				/>
				<Detail label="Network" value={receipt.network} />
				<Detail label="Created" value={formatDateTime(receipt.createdAt)} />
				<Detail label="Audit event" value={receipt.auditEventId ?? "-"} />
				<Detail label="Rationale" value={receipt.rationaleRecordId ?? "-"} />
			</div>

			<JsonBlock title="Budget Policy" value={budgetPolicy} />
			<JsonBlock title="Budget Decision" value={budgetDecision} />
			<JsonBlock title="Payment Response" value={receipt.paymentResponse} />
		</div>
	);
}

function Detail({ label, value }: { label: string; value: string }) {
	return (
		<Surface className="p-3">
			<Text role="label" tone="secondary">
				{label}
			</Text>
			<Text weight="medium" className="mt-1 break-all">
				{value}
			</Text>
		</Surface>
	);
}

function JsonBlock({
	title,
	value,
}: {
	title: string;
	value: Record<string, unknown> | null;
}) {
	return (
		<div className="space-y-2">
			<Text weight="medium">{title}</Text>
			<pre className="max-h-56 overflow-auto rounded-lg bg-kumo-fill p-3 type-tedix-caption">
				{value ? JSON.stringify(value, null, 2) : "null"}
			</pre>
		</div>
	);
}
