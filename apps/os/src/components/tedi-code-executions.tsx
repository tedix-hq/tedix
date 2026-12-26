import { SectionTitle } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";

export function TediCodeExecutions() {
	// The API requires a verified MCP caller for durable code. The browser
	// session does not carry that identity, even with tedi read permission.
	return (
		<section className="grid min-w-0 gap-3" aria-label="Code executions">
			<SectionTitle>Code executions</SectionTitle>
			<Text tone="secondary">
				Code execution history requires a Tedix MCP connection with access to
				this tedi.
			</Text>
		</section>
	);
}
