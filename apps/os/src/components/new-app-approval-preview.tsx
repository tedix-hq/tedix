import { useMemo } from "react";
import { AppRuntimeFrame } from "@/components/app-runtime-frame";
import { Text } from "@/components/kumo/text";
import { buildAppRuntimeDocument } from "@/lib/build-app-runtime-document";
import type { AppRuntimeHostResult } from "@/lib/app-runtime-protocol";
import { asRecord } from "@tedix/api-contract/utils/is-record";

export function NewAppApprovalPreview({
	name,
	files,
}: {
	name: string;
	files: unknown;
}) {
	const html = useMemo(() => {
		const source = asRecord(files);
		if (
			!source ||
			!Object.values(source).every((value) => typeof value === "string")
		)
			return null;
		return buildAppRuntimeDocument(source as Record<string, string>);
	}, [files]);
	if (!html)
		return (
			<Text role="caption" tone="secondary">
				A preview is unavailable for this app.
			</Text>
		);
	return (
		<figure className="m-0 grid min-w-0 gap-1">
			<Text as="figcaption" role="caption" tone="secondary">
				App preview · Sample data only
			</Text>
			<div className="max-h-80 min-w-0 overflow-auto rounded-lg border border-kumo-line">
				<div inert>
					<AppRuntimeFrame
						title={`Preview of ${name}`}
						html={html}
						preview
						emptyError="This preview couldn’t show the app"
						onCall={previewCall}
					/>
				</div>
			</div>
		</figure>
	);
}

// Before approval the browser can draw a screen, with no files, server, or storage.
async function previewCall(method: unknown): Promise<AppRuntimeHostResult> {
	return method === "context"
		? {
				ok: true,
				value: {
					settings: { preview: true },
					role: "viewer",
					grants: [],
					capabilities: [],
				},
			}
		: { ok: false, error: "not_permitted" };
}
