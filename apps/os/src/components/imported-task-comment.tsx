import type { ImportedTaskComment as Comment } from "@tedix/api-contract/schemas/work-item-import";
import { Text } from "@/components/kumo/text";

export function ImportedTaskComment({ body, author, date }: Comment) {
	return (
		<div className="grid min-w-0 gap-1">
			<Text as="p" role="label" tone="secondary" className="m-0 wrap-anywhere">
				Imported comment · {author || "Author not exported"} ·{" "}
				{date || "Date not exported"}
			</Text>
			<Text
				as="p"
				role="body"
				className="m-0 whitespace-pre-wrap wrap-anywhere"
			>
				{body}
			</Text>
		</div>
	);
}
