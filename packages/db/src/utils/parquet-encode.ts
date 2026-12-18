import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { ByteWriter } from "./parquet-binary";
import { encodeColumnPayload } from "./parquet-column-codec";
import {
	CODEC_UNCOMPRESSED,
	PAGE_TYPE_DATA,
	PARQUET_MAGIC,
	parquetPhysicalType,
	type ParquetColumnSpec,
} from "./parquet-schema";
import { CompactWriter, CT_BINARY, CT_I32, CT_STRUCT } from "./parquet-thrift";

const CONVERTED_TYPE_UTF8 = 0;
const REPETITION_OPTIONAL = 1;
const ENCODING_PLAIN = 0;
const ENCODING_RLE = 3;

/** Encode a flat table as Parquet v1 with uncompressed PLAIN values. */
export function encodeParquet(
	columns: readonly ParquetColumnSpec[],
	rows: readonly Record<string, JsonValue>[],
	metadata: Record<string, string> = {},
): Uint8Array<ArrayBuffer> {
	const file = new ByteWriter(Math.max(512, rows.length * 64));
	file.writeBytes(PARQUET_MAGIC);

	const columnMetaEntries: Array<{
		spec: ParquetColumnSpec;
		dataPageOffset: number;
		totalSize: number;
	}> = [];
	let totalRowGroupBytes = 0;

	for (const col of columns) {
		const dataPageOffset = file.length;
		const payloadBytes = encodeColumnPayload(col, rows);

		const pageHeaderWriter = new ByteWriter(64);
		const headerCompact = new CompactWriter(pageHeaderWriter);
		headerCompact.beginStruct();
		headerCompact.writeI32Field(1, PAGE_TYPE_DATA);
		headerCompact.writeI32Field(2, payloadBytes.byteLength);
		headerCompact.writeI32Field(3, payloadBytes.byteLength);
		headerCompact.writeStructField(5, () => {
			headerCompact.writeI32Field(1, rows.length);
			headerCompact.writeI32Field(2, ENCODING_PLAIN);
			headerCompact.writeI32Field(3, ENCODING_RLE);
			headerCompact.writeI32Field(4, ENCODING_RLE);
		});
		headerCompact.endStruct();
		const headerBytes = pageHeaderWriter.toUint8Array();

		file.writeBytes(headerBytes);
		file.writeBytes(payloadBytes);

		const totalSize = headerBytes.byteLength + payloadBytes.byteLength;
		totalRowGroupBytes += totalSize;
		columnMetaEntries.push({ spec: col, dataPageOffset, totalSize });
	}

	const footerStart = file.length;
	const footer = new CompactWriter(file);
	footer.beginStruct();
	// 1: version = 1
	footer.writeI32Field(1, 1);
	// 2: schema (root + one SchemaElement per column)
	footer.writeListHeader(2, CT_STRUCT, 1 + columns.length);
	footer.beginStruct();
	footer.writeStringField(4, "schema");
	footer.writeI32Field(5, columns.length);
	footer.endStruct();
	for (const col of columns) {
		footer.beginStruct();
		footer.writeI32Field(1, parquetPhysicalType(col.type));
		footer.writeI32Field(3, REPETITION_OPTIONAL);
		footer.writeStringField(4, col.name);
		if (col.type === "string") footer.writeI32Field(6, CONVERTED_TYPE_UTF8);
		footer.endStruct();
	}
	// 3: num_rows
	footer.writeI64Field(3, BigInt(rows.length));
	// 4: row_groups (one RowGroup)
	footer.writeListHeader(4, CT_STRUCT, 1);
	footer.beginStruct();
	footer.writeListHeader(1, CT_STRUCT, columnMetaEntries.length);
	for (const entry of columnMetaEntries) {
		footer.beginStruct();
		footer.writeI64Field(2, BigInt(entry.dataPageOffset));
		footer.writeStructField(3, () => {
			footer.writeI32Field(1, parquetPhysicalType(entry.spec.type));
			footer.writeListHeader(2, CT_I32, 2);
			footer.writeI32(ENCODING_RLE);
			footer.writeI32(ENCODING_PLAIN);
			footer.writeListHeader(3, CT_BINARY, 1);
			footer.writeString(entry.spec.name);
			footer.writeI32Field(4, CODEC_UNCOMPRESSED);
			footer.writeI64Field(5, BigInt(rows.length));
			footer.writeI64Field(6, BigInt(entry.totalSize));
			footer.writeI64Field(7, BigInt(entry.totalSize));
			footer.writeI64Field(9, BigInt(entry.dataPageOffset));
		});
		footer.endStruct();
	}
	footer.writeI64Field(2, BigInt(totalRowGroupBytes));
	footer.writeI64Field(3, BigInt(rows.length));
	footer.endStruct();

	// 5: key_value_metadata
	const kvEntries = Object.entries(metadata);
	if (kvEntries.length > 0) {
		footer.writeListHeader(5, CT_STRUCT, kvEntries.length);
		for (const [key, value] of kvEntries) {
			footer.beginStruct();
			footer.writeStringField(1, key);
			footer.writeStringField(2, value);
			footer.endStruct();
		}
	}
	// 6: created_by
	footer.writeStringField(6, "tedix-retention");
	footer.endStruct();

	const footerLength = file.length - footerStart;
	file.writeUint32LE(footerLength);
	file.writeBytes(PARQUET_MAGIC);
	return file.toUint8Array();
}
