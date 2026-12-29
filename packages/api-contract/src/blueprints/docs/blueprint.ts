import { z } from "zod";
import portableDocClient from "./doc-client.v3.generated.json";
import {
	OsBlueprintDefinitionSchema,
	type OsBlueprintDefinition,
} from "@tedix/api-contract/schemas/os-blueprint-definition";
import {
	OsDocumentBlockSchema,
	OsDocumentPatchOpSchema,
} from "@tedix/api-contract/schemas/os-output-document";
import { OsWorkspaceResourceSlotSchema } from "@tedix/api-contract/schemas/os-workspace-resources";

import { DOC_BLUEPRINT_VERSION } from "../../assets/office-editor-versions";
import { decodeClientSource } from "../decode-client-source";

export const DOC_CLIENT_SOURCE = decodeClientSource(
	portableDocClient.sourceBrotliBase64,
);

export const DOC_SERVER_SOURCE = String.raw`
function supportsBlockEditing(content) {
  if (content.file) return false;
  if (!content.richText) return true;
  const text = value => value ? [{type:"text",text:value}] : [];
  const paragraph = value => ({type:"paragraph",content:text(value)});
  const nodes = content.blocks.map(block => {
    switch (block.type) {
      case "paragraph": return paragraph(block.text);
      case "heading": return {type:"heading",attrs:{level:block.level},content:text(block.text)};
      case "quote": return {type:"blockquote",content:[paragraph(block.text)]};
      case "code": return {type:"codeBlock",attrs:{language:block.language ?? null},content:text(block.text)};
      case "list": return {type:block.ordered ? "orderedList" : "bulletList",content:block.items.map(item => ({type:"listItem",content:item ? [paragraph(item)] : []}))};
      case "checklist": return {type:"taskList",content:block.items.map(item => ({type:"taskItem",attrs:{checked:item.checked},content:[paragraph(item.text)]}))};
      case "divider": return {type:"horizontalRule"};
      case "tableOfContents": return {type:"tableOfContents"};
      case "callout": return {type:"callout",content:block.text ? [paragraph(block.text)] : []};
      case "toggle": return {type:"details",content:[{type:"detailsSummary",content:text(block.summary)},{type:"detailsContent",content:block.text ? [paragraph(block.text)] : []}]};
      case "table": return {type:"table",content:[block.headers,...block.rows].map((row,i) => ({type:"tableRow",content:block.headers.map((_,col) => ({type:i === 0 ? "tableHeader" : "tableCell",attrs:{colwidth:block.widths?.[col] ? [block.widths[col]] : null},content:[{type:"paragraph",attrs:{textAlign:block.align?.[col] || "left"},content:text(row[col] || "")}]}))}))};
      default: return null;
    }
  });
  const stable = value => JSON.stringify(value, function(key, entry) {
    return entry && typeof entry === "object" && !Array.isArray(entry) ? Object.fromEntries(Object.entries(entry).sort(([a],[b]) => a.localeCompare(b))) : entry;
  });
  return !nodes.includes(null) && stable(content.richText) === stable({type:"doc",content:nodes});
}
export class App {
  constructor(ctx, env) { this.env = env; }
  get slot() {
    const slot = this.env.CONFIG?.settings?.slot;
    if (typeof slot !== "string" || !slot) throw new Error("Document slot is not configured");
    return slot;
  }
  async readDocument(input = {}) {
    const result = await this.env.TEDIX.outputsRead(this.slot, {});
    if (result.revision?.content?.kind !== "document") throw new Error("This slot is not a document");
    return { ...result, blockEditingSupported: supportsBlockEditing(result.revision.content) };
  }
  async replaceDocument(input) {
    if (!input || input.content?.kind !== "document" || !Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
      throw new Error("A document and its expected revision are required");
    }
    await this.env.TEDIX.outputsWrite(this.slot, { content: input.content, expectedRevision: input.expectedRevision });
    return this.readDocument({});
  }
  async editDocument(input) {
    if (!input || !Array.isArray(input.ops) || !input.ops.length || !Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
      throw new Error("Document edits and their expected revision are required");
    }
    await this.env.TEDIX.outputsPatch(this.slot, { kind: "document", ops: input.ops, expectedRevision: input.expectedRevision });
    return this.readDocument({});
  }
  async exportMarkdown(input = {}) {
    const { output, revision } = await this.readDocument(input);
    const cell = value => String(value).replace(/\|/g, "\\|").replace(/\n/g, "<br>");
    const text = revision.content.blocks.map(block => {
      switch (block.type) {
        case "heading": return "#".repeat(block.level) + " " + block.text;
        case "paragraph": return block.text;
        case "quote": return block.text.split("\n").map(line => "> " + line).join("\n");
        case "callout": return "> " + block.text.replace(/\n/g, "\n> ");
        case "toggle": return block.summary + "\n\n" + block.text;
        case "list": return block.items.map((item, i) => (block.ordered ? (i + 1) + ". " : "- ") + item).join("\n");
        case "checklist": return block.items.map(item => "- [" + (item.checked ? "x" : " ") + "] " + item.text).join("\n");
        case "divider": return "---";
        case "tableOfContents": return "[TOC]";
        case "code": {
          const runs = block.text.match(/\x60+/g) || [];
          const fence = String.fromCharCode(96).repeat(Math.max(3, ...runs.map(run => run.length + 1)));
          return fence + (block.language || "") + "\n" + block.text + "\n" + fence;
        }
        case "table": return [block.headers, block.headers.map(() => "---"), ...block.rows].map(row => "| " + row.map(cell).join(" | ") + " |").join("\n");
        default: throw new Error("Unsupported document block: " + block.type);
      }
    }).join("\n\n");
    return { outputId: output.id, revision: revision.revision, title: output.title, mimeType: "text/markdown", text,
      projection: revision.content.richText ? "semantic_blocks" : "complete" };
  }
}
`;

export const DOC_README = `# Doc

Doc reads and edits the document output bound to its named workspace slot.
The output owns the content, revision history and source access rules. App
storage never holds a second copy of the document.

Changes save by themselves a moment after you stop typing, and only the
paragraphs you changed are sent; Cmd/Ctrl+S saves at once. When someone else
saves, their changes appear without interrupting
you. If you both changed the same part, Doc asks which version to keep.
Unsaved changes stay in the workspace panel's memory and are restored after
an authorized read. Saves use the scoped output capability with an 8 MB limit.
Word, PDF, HTML and PNG exports use the saved document; Markdown exports its
text and structure. No remote scripts are loaded.

Agent methods: readDocument({}), replaceDocument({content, expectedRevision}),
editDocument({ops, expectedRevision}) and exportMarkdown({}). Edits use the
same output capabilities as the editor and remain subject to access and
approval policy.
`;

export function buildDocBlueprint(slot = "document"): OsBlueprintDefinition {
	OsWorkspaceResourceSlotSchema.parse(slot);
	const block = z.toJSONSchema(OsDocumentBlockSchema);
	const patch = z.toJSONSchema(OsDocumentPatchOpSchema);
	const expectedRevision = { type: "integer", minimum: 1 };
	return OsBlueprintDefinitionSchema.parse({
		gadgets: [
			{
				name: "Doc",
				manifest: {
					entry: "tedix:runtime/v1",
					description: "Write and review a document with revision history.",
					capabilities: ["docs.workspaceLook"],
					config: {
						version: 1,
						settings: {
							slot,
							editor: "document-v4",
							readySignal: true,
							blueprintVersion: DOC_BLUEPRINT_VERSION,
						},
					},
					resourceGrants: [
						{
							slot,
							operations: ["outputs.read", "outputs.write", "outputs.patch"],
						},
					],
					operations: [
						{
							name: "readDocument",
							description: "Read the current document and its revision.",
							input: {
								type: "object",
								properties: {},
								additionalProperties: false,
							},
							effect: "read",
							outputSlot: slot,
						},
						{
							name: "replaceDocument",
							description:
								"Replace a document at an expected revision; preserve any richText or file fields that should remain.",
							input: {
								type: "object",
								properties: {
									content: {
										type: "object",
										properties: {
											kind: { const: "document", type: "string" },
											blocks: { type: "array", items: block, maxItems: 500 },
											richText: { type: "object" },
											file: { type: "object" },
										},
										required: ["kind", "blocks"],
										additionalProperties: false,
									},
									expectedRevision,
								},
								required: ["content", "expectedRevision"],
								additionalProperties: false,
							},
							effect: "write",
							outputSlot: slot,
						},
						{
							name: "editDocument",
							description:
								"Apply ordered insert, replace or delete block edits at an expected revision.",
							input: {
								type: "object",
								properties: {
									ops: {
										type: "array",
										items: patch,
										minItems: 1,
										maxItems: 100,
									},
									expectedRevision,
								},
								required: ["ops", "expectedRevision"],
								additionalProperties: false,
							},
							effect: "write",
							outputSlot: slot,
						},
						{
							name: "exportMarkdown",
							description:
								"Export saved semantic document blocks as Markdown with their source revision.",
							input: {
								type: "object",
								properties: {},
								additionalProperties: false,
							},
							effect: "read",
							outputSlot: slot,
						},
					],
				},
				files: {
					"client.js": DOC_CLIENT_SOURCE,
					"server.js": DOC_SERVER_SOURCE,
					"README.md": DOC_README,
				},
			},
		],
		requirements: {
			version: 1,
			outputs: [
				{ gadget: "Doc", kind: "document", title: "Untitled document", slot },
			],
		},
	});
}
