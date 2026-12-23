const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const BYTES_PER_MB = 1048576;
const toMB = bytes => Number((bytes / BYTES_PER_MB).toFixed(3));

const [wasmPath, packPath, outputPath] = process.argv.slice(2);
if (!wasmPath || !packPath || !outputPath) {
  throw new Error("Usage: node measure-compression.cjs <wasm> <pck> <output.json>");
}
const files = [wasmPath, packPath].map(filePath => {
  const bytes = fs.readFileSync(filePath);
  const compressed = zlib.brotliCompressSync(bytes, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
  });
  fs.writeFileSync(`${filePath}.br`, compressed);
  return {
    name: path.basename(filePath),
    rawBytes: bytes.length,
    rawMB: toMB(bytes.length),
    brotliBytes: compressed.length,
    brotliMB: toMB(compressed.length),
  };
});
const record = { measuredAt: new Date().toISOString(), brotliQuality: 11, files };
fs.writeFileSync(outputPath, `${JSON.stringify(record, null, 2)}\n`);
console.log(JSON.stringify(record));
