#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { inspectWasmFile } = require("../reference-tools/check-wechat-wasm-compatibility.cjs");

function uleb(value) {
  const bytes = [];
  let remaining = value >>> 0;
  do {
    let byte = remaining & 0x7f;
    remaining >>>= 7;
    if (remaining !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (remaining !== 0);
  return bytes;
}

function section(id, payload) {
  return Buffer.from([id, ...uleb(payload.length), ...payload]);
}

function customSection(name, payload) {
  const nameBytes = Buffer.from(name, "utf8");
  return section(0, Buffer.from([...uleb(nameBytes.length), ...nameBytes, ...payload]));
}

function codeSection(instructions) {
  const body = Buffer.from([0x00, ...instructions, 0x0b]); // no locals, instructions, end
  const functionBody = Buffer.from([...uleb(body.length), ...body]);
  return section(10, Buffer.from([0x01, ...functionBody]));
}

function wasmModule({ features = [], exceptionSection = false, instructions }) {
  const featurePayload = Buffer.from([
    ...uleb(features.length),
    ...features.flatMap(({ prefix = "+", name }) => {
      const nameBytes = Buffer.from(name, "utf8");
      return [prefix.charCodeAt(0), ...uleb(nameBytes.length), ...nameBytes];
    }),
  ]);
  const parts = [Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])];
  if (exceptionSection) parts.push(section(13, Buffer.from([0x00])));
  parts.push(section(3, Buffer.from([0x01, 0x00])));
  parts.push(codeSection(instructions));
  if (features.length > 0) parts.push(customSection("target_features", featurePayload));
  return Buffer.concat(parts);
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "godotcsx-wasm-scan-"));
function inspect(name, bytes) {
  const filePath = path.join(tempDir, `${name}.wasm`);
  fs.writeFileSync(filePath, bytes);
  return inspectWasmFile(filePath, "custom-built-template-wasm");
}

try {
  const ehWasm = inspect("eh-wasm", wasmModule({ exceptionSection: true, features: [{ name: "exception-handling" }], instructions: [0x0b] }));
  assert.equal(ehWasm.status, "inspected");
  assert.equal(ehWasm.hasExceptionSection, true);
  assert.deepEqual(ehWasm.forbiddenTargetFeatures.map(item => item.name), ["exception-handling"]);

  const ehJs = inspect("eh-js", wasmModule({ instructions: [0x0b] }));
  assert.equal(ehJs.status, "inspected");
  assert.equal(ehJs.hasExceptionSection, false);

  const overlongCallIndirect = [0x11, 0x80, 0x00, 0x00];
  const simdThenCall = inspect("simd", wasmModule({
    features: [{ name: "simd128" }],
    instructions: [0xfd, 0x0d, ...Array(16).fill(0), ...overlongCallIndirect, 0x0b],
  }));
  assert.equal(simdThenCall.status, "inspected");
  assert.equal(simdThenCall.overlongCallIndirectCount, 1);

  const atomicThenCall = inspect("atomic", wasmModule({
    instructions: [0xfe, 0x10, 0x00, 0x00, ...overlongCallIndirect, 0x0b],
  }));
  assert.equal(atomicThenCall.status, "inspected");
  assert.equal(atomicThenCall.overlongCallIndirectCount, 1);

  const simdLaneStoreThenCall = inspect("simd-lane-store", wasmModule({
    features: [{ name: "simd128" }],
    instructions: [0xfd, 0x58, 0x00, 0x00, 0x07, ...overlongCallIndirect, 0x0b],
  }));
  assert.equal(simdLaneStoreThenCall.status, "inspected");
  assert.equal(simdLaneStoreThenCall.overlongCallIndirectCount, 1);

  const unsupported = inspect("unsupported", wasmModule({ instructions: [0xff] }));
  assert.equal(unsupported.status, "failed");
  assert.equal(unsupported.blocking, true);

  const cliCandidate = path.join(tempDir, "cli-overlong.wasm");
  const cliModule = wasmModule({ instructions: [...overlongCallIndirect, 0x0b] });
  fs.writeFileSync(cliCandidate, cliModule);
  const checkerPath = path.resolve(__dirname, "../reference-tools/check-wechat-wasm-compatibility.cjs");
  const cliResult = childProcess.spawnSync(process.execPath, [checkerPath, "--strict", "--inspect-wasm", cliCandidate], {
    encoding: "utf8",
    env: { ...process.env, GODOTCSX_WORK_ORDERS_ONLY: "1" },
  });
  assert.notEqual(cliResult.status, 0, "strict CLI must reject overlong call_indirect on a custom template role");
  const generatedReportPath = path.resolve(__dirname, "../../.generated-checks/wechat-wasm-compatibility.json");
  const generatedReport = JSON.parse(fs.readFileSync(generatedReportPath, "utf8"));
  assert.equal(generatedReport.status, "blocked");
  assert.equal(generatedReport.blockingOverlongCallIndirectArtifacts.length, 1);

  console.log("PASS: EH-Wasm is detected");
  console.log("PASS: EH-JS module without EH is scanned");
  console.log("PASS: SIMD immediate is skipped and later call_indirect is scanned");
  console.log("PASS: atomic immediate is skipped and later call_indirect is scanned");
  console.log("PASS: SIMD lane memory immediate is skipped and later call_indirect is scanned");
  console.log("PASS: unsupported opcode produces a blocking scan failure");
  console.log("PASS: strict CLI final decision blocks overlong call_indirect on custom template role");
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
