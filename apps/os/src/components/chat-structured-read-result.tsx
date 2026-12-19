import { Fragment } from "react";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

/**
 * Direct-read results contain tool-authored keys and values. Sanitize both at
 * the render site: React escapes markup, but invisible direction controls can
 * still reorder the text a reader sees.
 */
export function StructuredReadResult({ value }: { value: unknown }) {
	if (Array.isArray(value)) {
		const items = value.slice(0, 20);
		const omitted = value.length - items.length;
		return (
			<div className="grid gap-2">
				{items.map((item, index) => (
					<Surface key={index} className="p-2">
						<StructuredReadResult value={item} />
					</Surface>
				))}
				{omitted > 0 && (
					<Text role="caption" tone="secondary">
						{`${omitted} ${omitted === 1 ? "item" : "items"} omitted`}
					</Text>
				)}
			</div>
		);
	}
	if (value && typeof value === "object") {
		const entries = Object.entries(value);
		const fields = entries.slice(0, 40);
		const omitted = entries.length - fields.length;
		return (
			<>
				<dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[minmax(8rem,auto)_1fr]">
					{fields.map(([key, item]) => (
						<Fragment key={key}>
							<Text as="dt" role="label" tone="secondary" weight="medium">
								{sanitizeUntrustedText(key)}
							</Text>
							<Text as="dd" role="body" className="m-0 min-w-0 break-words">
								{item && typeof item === "object" ? (
									<StructuredReadResult value={item} />
								) : (
									sanitizeUntrustedText(String(item ?? "—"))
								)}
							</Text>
						</Fragment>
					))}
				</dl>
				{omitted > 0 && (
					<Text role="caption" tone="secondary">
						{`${omitted} ${omitted === 1 ? "field" : "fields"} omitted`}
					</Text>
				)}
			</>
		);
	}
	return <span>{sanitizeUntrustedText(String(value ?? "—"))}</span>;
}
