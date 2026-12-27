import { SectionTitle } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";

export function TediCodeExecutions() {
	// The API requires a verified MCP caller for durable code. The browser
	// session does not carry that identity, even with tedi read permission.
	return (
		<section className="grid min-w-0 gap-3" aria-label="Code it has run">
			<SectionTitle>Code it has run</SectionTitle>
			<Text tone="secondary">
				This list cannot be shown here. An agent connected to Tedix with access
				to this tedi can read it for you.
			</Text>
		</section>
	);
}
