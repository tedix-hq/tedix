import type { OsDocumentAppearance } from "@tedix/api-contract/schemas/os-output-document";
import { WORD_FOOTER_BOOKMARK } from "@tedix/api-contract/utils/office-file-format";
import {
	a4PageSize,
	lookFooter,
	lookMargins,
} from "@tedix/api-contract/utils/os-document-look";
import { imageRunXml } from "./docx-images";
import { runXml } from "./docx-inline";
import { type DocumentAssets, REL_NS, WORD_NS } from "./docx-package-types";
import { relationships, xmlPart, type ZipEntry } from "./zip";

const twips = (millimeters: number) => Math.round((millimeters * 1440) / 25.4);

/** The paper and its margins, in twips: A4 with a company's look. */
export function pageSize(appearance: OsDocumentAppearance | undefined) {
	const look = appearance?.look;
	// Older Word exports used Full width for landscape before it had its own setting.
	const landscape = look?.orientation
		? look.orientation === "landscape"
		: appearance?.wide === true;
	if (!look) {
		const side = landscape ? 540 : 810;
		return {
			landscape,
			width: landscape ? 15840 : 12240,
			height: landscape ? 12240 : 15840,
			top: 810,
			right: side,
			bottom: 810,
			left: side,
		};
	}
	const margins = lookMargins(look);
	const { width, height } = a4PageSize(landscape);
	return {
		landscape,
		width: twips(width),
		height: twips(height),
		top: twips(margins.top),
		right: twips(margins.right),
		bottom: twips(margins.bottom),
		left: twips(margins.left),
	};
}

const NAMESPACES = `xmlns:w="${WORD_NS}" xmlns:r="${REL_NS}" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"`;
const TIGHT = '<w:spacing w:after="0" w:line="264" w:lineRule="auto"/>';

const line = (runs: string, align = "left") =>
	`<w:p><w:pPr>${TIGHT}<w:jc w:val="${align}"/></w:pPr>${runs}</w:p>`;
const lines = (text: string, style: string, align?: string) =>
	text
		.split("\n")
		.map((part) =>
			line(runXml(part).replaceAll("<w:r>", `<w:r>${style}`), align),
		)
		.join("");
/** Columns side by side, without visible borders. */
const columns = (cells: { width: number; xml: string }[], top = "") =>
	`<w:tbl><w:tblPr><w:tblW w:w="${cells.reduce((sum, cell) => sum + cell.width, 0)}" w:type="dxa"/>${top ? `<w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="${top}"/></w:tblBorders>` : ""}<w:tblLayout w:type="fixed"/><w:tblCellMar><w:left w:w="0" w:type="dxa"/><w:right w:w="115" w:type="dxa"/></w:tblCellMar></w:tblPr>` +
	`<w:tblGrid>${cells.map(({ width }) => `<w:gridCol w:w="${width}"/>`).join("")}</w:tblGrid><w:tr>${cells.map(({ width, xml }) => `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/></w:tcPr>${xml}</w:tc>`).join("")}</w:tr></w:tbl>`;

/** The letterhead, the footers and the section that uses them. */
export function pageParts(
	appearance: OsDocumentAppearance | undefined,
	size: ReturnType<typeof pageSize>,
	footerRuns: string,
) {
	const { pageNumbers, look } = appearance ?? {};
	const textWidth = size.width - size.left - size.right;
	const parts: ZipEntry[] = [];
	const links: Parameters<typeof relationships>[0] = [];
	const references: string[] = [];
	let contentTypes = "";
	function add(
		kind: "header" | "footer",
		page: "default" | "first",
		body: string,
	) {
		const name = `${kind}${page === "default" ? 1 : 2}`;
		const id = `page-${name}`;
		const tag = kind === "header" ? "hdr" : "ftr";
		parts.push(
			xmlPart(`word/${name}.xml`, `<w:${tag} ${NAMESPACES}>${body}</w:${tag}>`),
		);
		links.push({ id, type: `${REL_NS}/${kind}`, target: `${name}.xml` });
		contentTypes += `<Override PartName="/word/${name}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${kind}+xml"/>`;
		references.push(`<w:${kind}Reference w:type="${page}" r:id="${id}"/>`);
		return name;
	}
	const number =
		'<w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple>';
	const company = lookFooter(look);
	const logo = look?.logo;
	const address = look?.letterhead?.trim() ?? "";
	const letterhead = Boolean(logo || address);
	if (letterhead) {
		const own = { links: [], images: [] } as unknown as DocumentAssets;
		// The document's own pictures are numbered from one as well.
		const apart = (value: string) => value.replaceAll("image", "letter");
		const picture = logo
			? imageRunXml(
					{
						type: "image",
						attrs: { src: logo.src, width: logo.width, alt: "Logo" },
					},
					own,
				).replaceAll('r:embed="image1"', 'r:embed="letter1"')
			: "";
		const addressXml = lines(
			address,
			"",
			logo?.position === "center" ? "center" : "left",
		);
		const half = Math.floor(textWidth / 2);
		const left = { width: textWidth - half, xml: line("") };
		const right = { width: half, xml: line("") };
		if (logo?.position === "right") {
			left.xml = addressXml;
			right.xml = line(picture, "right");
		} else {
			if (logo) left.xml = line(picture);
			right.xml = addressXml;
		}
		const name = add(
			"header",
			"first",
			(logo?.position === "center"
				? line(picture, "center") + addressXml
				: columns([left, right])) + line(""),
		);
		if (own.images.length)
			parts.push(
				...own.images.map((image) => ({ ...image, name: apart(image.name) })),
				xmlPart(
					`word/_rels/${name}.xml.rels`,
					relationships(
						own.links.map((link) => ({
							...link,
							id: apart(link.id),
							target: apart(link.target),
						})),
					),
				),
			);
	}
	if (company.length) {
		const width = Math.floor(textWidth / 3);
		const style = '<w:rPr><w:color w:val="5F5F5F"/><w:sz w:val="15"/></w:rPr>';
		const body =
			columns(
				[0, 1, 2].map((index) => ({
					width,
					xml: lines(company[index] ?? "", style),
				})),
				(look?.accentColor ?? "#c8c8c8").slice(1).toUpperCase(),
			) + line(pageNumbers ? number : "", "right");
		add("footer", "default", body);
		add("footer", "first", body);
		// With the company's own footer, the document's line moves to the top.
		if (footerRuns)
			add(
				"header",
				"default",
				line(
					`<w:bookmarkStart w:id="0" w:name="${WORD_FOOTER_BOOKMARK}"/>${footerRuns}<w:bookmarkEnd w:id="0"/>`,
				),
			);
	} else if (footerRuns || pageNumbers) {
		const body = (runs = "") =>
			`<w:p><w:pPr><w:tabs><w:tab w:val="center" w:pos="${Math.round(textWidth / 2)}"/><w:tab w:val="right" w:pos="${textWidth}"/></w:tabs></w:pPr>` +
			`<w:r><w:tab/></w:r>${runs}${pageNumbers ? `<w:r><w:tab/></w:r>${number}` : ""}</w:p>`;
		// The footer text starts on the second page; the number is on every page.
		add("footer", "default", body(footerRuns));
		add("footer", "first", body());
	}
	const hasFooter = company.length > 0 || Boolean(footerRuns || pageNumbers);
	const sectionXml =
		`<w:sectPr>${references.join("")}<w:pgSz w:w="${size.width}" w:h="${size.height}"${size.landscape ? ' w:orient="landscape"' : ""}/>` +
		`<w:pgMar w:top="${size.top}" w:right="${size.right}" w:bottom="${size.bottom}" w:left="${size.left}" w:header="${letterhead ? Math.min(size.top, 720) : 720}" w:footer="${hasFooter ? 360 : 720}" w:gutter="0"/>${references.length ? "<w:titlePg/>" : ""}</w:sectPr>`;
	return { sectionXml, parts, links, contentTypes };
}
