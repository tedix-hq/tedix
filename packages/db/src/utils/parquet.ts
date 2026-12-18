import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { ByteReader } from "./parquet-binary";
import { decodeColumnPayload } from "./parquet-column-codec";
import {
	CODEC_UNCOMPRESSED,
	columnTypeFromParquet,
	PAGE_TYPE_DATA,
	PARQUET_MAGIC,
	PARQUET_TYPE,
	type ParquetColumnSpec,
} from "./parquet-schema";
import {
	CompactReader,
	CT_BINARY,
	CT_I32,
	CT_I64,
	CT_LIST,
	CT_STRUCT,
} from "./parquet-thrift";

export interface ParquetDecodedFile {
	columns: ParquetColumnSpec[];
	rows: Record<string, JsonValue>[];
	metadata: Record<string, string>;
}

function hasMagic(bytes: Uint8Array, offset: number): boolean {
	return (
		bytes[offset] === PARQUET_MAGIC[0] &&
		bytes[offset + 1] === PARQUET_MAGIC[1] &&
		bytes[offset + 2] === PARQUET_MAGIC[2] &&
		bytes[offset + 3] === PARQUET_MAGIC[3]
	);
}

/** Decode a flat Parquet file written by `encodeParquet` (or compatible UNCOMPRESSED PLAIN writers). */
export function decodeParquet(bytes: Uint8Array): ParquetDecodedFile {
	if (bytes.byteLength < 12) throw new Error("Invalid Parquet file: too short");
	if (!hasMagic(bytes, 0) || !hasMagic(bytes, bytes.byteLength - 4))
		throw new Error("Invalid Parquet file: bad magic bytes");
	const footerLen = new DataView(
		bytes.buffer,
		bytes.byteOffset + bytes.byteLength - 8,
		4,
	).getUint32(0, true);
	const footerStart = bytes.byteLength - 8 - footerLen;
	if (footerStart < 4)
		throw new Error("Invalid Parquet file: footer length out of bounds");

	const reader = new ByteReader(bytes);
	reader.offset = footerStart;
	const compact = new CompactReader(reader);

	const columns: ParquetColumnSpec[] = [];
	const rowGroups: Array<{
		numRows: number;
		columns: Array<{
			name: string;
			physicalType: number;
			codec: number;
			numValues: number;
			dataPageOffset: number;
		}>;
	}> = [];
	const metadata: Record<string, string> = {};

	compact.readStruct((fieldId, fieldType) => {
		if (fieldId === 2 && fieldType === CT_LIST) {
			const { size } = compact.readListHeader();
			for (let i = 0; i < size; i++) {
				let name = "";
				let physicalType: number | null = null;
				let isRoot = false;
				compact.readStruct((sfId, sfType) => {
					if (sfId === 1 && sfType === CT_I32) physicalType = compact.readI32();
					else if (sfId === 4 && sfType === CT_BINARY)
						name = compact.readString();
					else if (sfId === 5 && sfType === CT_I32) {
						compact.readI32();
						isRoot = true;
					} else compact.skip(sfType);
				});
				if (!isRoot && physicalType !== null) {
					columns.push({
						name,
						type: columnTypeFromParquet(physicalType),
					});
				}
			}
		} else if (fieldId === 4 && fieldType === CT_LIST) {
			const { size } = compact.readListHeader();
			for (let rg = 0; rg < size; rg++) {
				let rgRows = 0;
				const rgCols: Array<{
					name: string;
					physicalType: number;
					codec: number;
					numValues: number;
					dataPageOffset: number;
				}> = [];
				compact.readStruct((rgField, rgType) => {
					if (rgField === 1 && rgType === CT_LIST) {
						const colList = compact.readListHeader();
						for (let c = 0; c < colList.size; c++) {
							let name = "";
							let physicalType: number = PARQUET_TYPE.BYTE_ARRAY;
							let codec = CODEC_UNCOMPRESSED;
							let numValues = 0;
							let dataPageOffset = 0;
							compact.readStruct((ccField, ccType) => {
								if (ccField === 3 && ccType === CT_STRUCT) {
									compact.readStruct((cmField, cmType) => {
										if (cmField === 1 && cmType === CT_I32)
											physicalType = compact.readI32();
										else if (cmField === 3 && cmType === CT_LIST) {
											const path = compact.readListHeader();
											const parts: string[] = [];
											for (let p = 0; p < path.size; p++)
												parts.push(compact.readString());
											name = parts.join(".");
										} else if (cmField === 4 && cmType === CT_I32)
											codec = compact.readI32();
										else if (cmField === 5 && cmType === CT_I64)
											numValues = Number(compact.readI64());
										else if (cmField === 9 && cmType === CT_I64)
											dataPageOffset = Number(compact.readI64());
										else compact.skip(cmType);
									});
								} else compact.skip(ccType);
							});
							rgCols.push({
								name,
								physicalType,
								codec,
								numValues,
								dataPageOffset,
							});
						}
					} else if (rgField === 3 && rgType === CT_I64) {
						rgRows = Number(compact.readI64());
					} else compact.skip(rgType);
				});
				rowGroups.push({ numRows: rgRows, columns: rgCols });
			}
		} else if (fieldId === 5 && fieldType === CT_LIST) {
			const { size } = compact.readListHeader();
			for (let i = 0; i < size; i++) {
				let key = "";
				let value = "";
				compact.readStruct((kvId, kvType) => {
					if (kvId === 1 && kvType === CT_BINARY) key = compact.readString();
					else if (kvId === 2 && kvType === CT_BINARY)
						value = compact.readString();
					else compact.skip(kvType);
				});
				if (key) metadata[key] = value;
			}
		} else compact.skip(fieldType);
	});

	const rows: Record<string, JsonValue>[] = [];
	for (const rg of rowGroups) {
		const baseRowIndex = rows.length;
		for (let i = 0; i < rg.numRows; i++) rows.push({});

		for (const col of rg.columns) {
			if (col.codec !== CODEC_UNCOMPRESSED)
				throw new Error(`Unsupported Parquet codec: ${col.codec}`);
			reader.offset = col.dataPageOffset;
			let numValues = col.numValues;
			let pageType = PAGE_TYPE_DATA;
			compact.readStruct((phId, phType) => {
				if (phId === 1 && phType === CT_I32) pageType = compact.readI32();
				else if (phId === 5 && phType === CT_STRUCT) {
					compact.readStruct((dpId, dpType) => {
						if (dpId === 1 && dpType === CT_I32) numValues = compact.readI32();
						else compact.skip(dpType);
					});
				} else compact.skip(phType);
			});
			if (pageType !== PAGE_TYPE_DATA)
				throw new Error(`Unsupported Parquet page type: ${pageType}`);

			decodeColumnPayload(reader, col, numValues, rows, baseRowIndex);
		}
	}

	return { columns, rows, metadata };
}
