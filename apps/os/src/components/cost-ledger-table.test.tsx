import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { CostSourceCell } from "./cost-ledger-table";

it("shows a readable source and keeps the raw id on hover", () => {
	const container = document.createElement("div");
	container.innerHTML = renderToStaticMarkup(
		<table>
			<tbody>
				<tr>
					<CostSourceCell source="key/azure-openai:voice" />
					<CostSourceCell source="key/aws-bedrock-europe:runner" />
					<CostSourceCell source="ai-gateway-log:voice-stt" />
					<CostSourceCell source="kernel" />
				</tr>
			</tbody>
		</table>,
	);

	const cells = [...container.querySelectorAll("td")];
	expect(cells.map((cell) => cell.textContent)).toEqual([
		"Azure OpenAI key · Voice",
		"Amazon Bedrock key · Runner",
		"AI Gateway · Speech to text",
		"Kernel",
	]);
	expect(cells.map((cell) => cell.getAttribute("title"))).toEqual([
		"key/azure-openai:voice",
		"key/aws-bedrock-europe:runner",
		"ai-gateway-log:voice-stt",
		"kernel",
	]);
});
