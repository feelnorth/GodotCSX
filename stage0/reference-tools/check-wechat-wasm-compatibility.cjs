const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const root = path.resolve(__dirname, "..", "..");
const outputDir = path.join(root, ".generated-checks");
const outputPath = path.join(outputDir, "wechat-wasm-compatibility.json");
const defaultTemplateDir = path.join(process.env.APPDATA || "", "Godot", "export_templates", "4.6.2.stable");
const selectedTemplateNames = new Set(["web_nothreads_release.zip"]);
const forbiddenTargetFeatures = new Set(["call-indirect-overlong", "exception-handling"]);
const exceptionHandlingOpcodes = new Set([0x06, 0x07, 0x08, 0x09, 0x18, 0x19, 0x1f]);
const strict = process.argv.includes("--strict");

function main() {
  fs.mkdirSync(outputDir, { recursive: true });
  const wasmFiles = collectWasmFiles(parseInspectWasmArguments());
  const templateFiles = collectTemplateFiles();
  const inspectedWasm = wasmFiles.map(candidate => inspectWasmFile(candidate.filePath, candidate.role));
  const inspectedTemplates = templateFiles.map(candidate => inspectTemplateZip(candidate.filePath, candidate.role));
  const bridgeCallbackReturn = inspectJavaScriptBridgeCallbackReturn();
  const incompatible = [
    ...inspectedWasm.filter(item => item.hasExceptionSection),
    ...inspectedTemplates.filter(item => item.hasExceptionSection),
  ];
  const forbiddenFeatureArtifacts = [
    ...inspectedWasm.filter(item => (item.forbiddenTargetFeatures || []).length > 0),
    ...inspectedTemplates.flatMap(item =>
      item.entries
        ? item.entries.filter(entry => (entry.forbiddenTargetFeatures || []).length > 0)
        : [],
    ),
  ];
  const overlongCallIndirectArtifacts = [
    ...inspectedWasm.filter(item => (item.overlongCallIndirectCount || 0) > 0),
    ...inspectedTemplates.flatMap(item =>
      item.entries
        ? item.entries.filter(entry => (entry.overlongCallIndirectCount || 0) > 0)
        : [],
    ),
  ];
  const blockingIncompatible = incompatible.filter(item => item.blocking);
  const blockingForbiddenFeatureArtifacts = forbiddenFeatureArtifacts.filter(item => item.blocking);
  const blockingOverlongCallIndirectArtifacts = overlongCallIndirectArtifacts.filter(
    item => item.blocking && isOverlongCallIndirectBlockingRole(item.role),
  );
  const blockingScanFailures = [
    ...inspectedWasm,
    ...inspectedTemplates,
    ...inspectedTemplates.flatMap(item => item.entries || []),
  ].filter(item => item.blocking && (item.status === "failed" || item.status === "missing-wasm"));
  const blockingSourceIssues = bridgeCallbackReturn.blocking && bridgeCallbackReturn.status !== "passed" ? [bridgeCallbackReturn] : [];

  const report = {
    status:
      blockingIncompatible.length > 0 ||
      blockingForbiddenFeatureArtifacts.length > 0 ||
      blockingOverlongCallIndirectArtifacts.length > 0 ||
      blockingScanFailures.length > 0 ||
      blockingSourceIssues.length > 0
        ? "blocked"
        : "passed",
    boundary:
      "Static WeChat WASM compatibility diagnosis. It detects WebAssembly exception handling section 13 and forbidden target_features that current WeChat DevTools WXWebAssembly rejects or miscompiles in simulator logs. Only exported wasm, selected Godot templates, and custom build candidates are strict blockers; other installed templates are advisory.",
    checkedAt: new Date().toISOString(),
    selectedTemplateNames: Array.from(selectedTemplateNames),
    forbiddenTargetFeatures: Array.from(forbiddenTargetFeatures),
    wasmFiles: inspectedWasm,
    installedTemplates: inspectedTemplates,
    bridgeCallbackReturn,
    incompatibleArtifacts: incompatible,
    blockingIncompatibleArtifacts: blockingIncompatible,
    forbiddenFeatureArtifacts,
    blockingForbiddenFeatureArtifacts,
    overlongCallIndirectArtifacts,
    blockingOverlongCallIndirectArtifacts,
    blockingScanFailures,
    blockingSourceIssues,
    recommendation:
      blockingScanFailures.length > 0
        ? "A strict candidate could not be scanned completely. Treat the artifact as blocked and update the instruction scanner before accepting it."
        : blockingIncompatible.length > 0
        ? "Build or install a Godot Web export template without Wasm EH. For Godot 4.6.2, inspect platform/web/detect.py and replace SUPPORT_LONGJMP='wasm' with a WeChat-compatible longjmp mode before compiling custom web_nothreads_release.zip."
        : blockingOverlongCallIndirectArtifacts.length > 0
          ? "Canonicalize Web side modules after linking so call_indirect immediates use canonical LEB encoding. For godottsx_runtime.wasm, run tools/web-wasm-side-module-abi/canonicalize-side-module-wasm.cjs or rebuild via native/godottsx_runtime/SConstruct."
        : blockingForbiddenFeatureArtifacts.length > 0
          ? "Rebuild custom Web side modules without forbidden target_features. For godottsx_runtime.wasm, keep godot-cpp Web side-module flags aligned with the patched Godot Web template and avoid SUPPORT_LONGJMP='wasm'."
        : "No Wasm EH section was detected in inspected files.",
  };

  fs.writeFileSync(outputPath, JSON.stringify(report, null, 2));
  console.log(`WeChat WASM compatibility report: ${outputPath}`);
  console.log(`Status: ${report.status}`);
  if (incompatible.length > 0) {
    console.log(
      `Wasm EH section detected in ${incompatible.length} inspected artifact(s); ${blockingIncompatible.length} strict blocker(s).`,
    );
  }
  if (forbiddenFeatureArtifacts.length > 0) {
    console.log(
      `Forbidden target_features detected in ${forbiddenFeatureArtifacts.length} inspected artifact(s); ${blockingForbiddenFeatureArtifacts.length} strict blocker(s).`,
    );
  }
  if (overlongCallIndirectArtifacts.length > 0) {
    console.log(
      `Overlong call_indirect encoding detected in ${overlongCallIndirectArtifacts.length} inspected artifact(s); ${blockingOverlongCallIndirectArtifacts.length} strict blocker(s).`,
    );
  }
  if (
    strict &&
    (blockingIncompatible.length > 0 ||
      blockingForbiddenFeatureArtifacts.length > 0 ||
      blockingOverlongCallIndirectArtifacts.length > 0 ||
      blockingScanFailures.length > 0 ||
      blockingSourceIssues.length > 0)
  ) {
    process.exit(1);
  }
}

function parseInspectWasmArguments() {
  const values = [];
  for (let index = 0; index < process.argv.length; index += 1) {
    const argument = process.argv[index];
    if (argument.startsWith("--inspect-wasm=")) {
      values.push(argument.slice("--inspect-wasm=".length));
    } else if (argument === "--inspect-wasm" && process.argv[index + 1]) {
      values.push(process.argv[index + 1]);
      index += 1;
    }
  }
  return values;
}

function inspectJavaScriptBridgeCallbackReturn() {
  const sourcePath = path.join(
    root,
    ".tools",
    "godot-4.6.2-src",
    "platform",
    "web",
    "javascript_bridge_singleton.cpp",
  );
  if (!fs.existsSync(sourcePath)) {
    return {
      status: "missing-source",
      blocking: false,
      artifact: sourcePath,
      recommendation:
        "Godot source tree is not present, so callback return forwarding can only be proven by DevTools runtime smoke.",
    };
  }
  const source = fs.readFileSync(sourcePath, "utf8");
  const capturesReturn = /Variant\s+ret\s*=\s*obj->_callable\.call\(arg\)\s*;/.test(source);
  const discardsReturn = /obj->_callable\.call\(arg\)\s*;[\s\S]{0,220}Variant\s+ret\s*;/.test(source);
  return {
    status: capturesReturn && !discardsReturn ? "passed" : "blocked",
    blocking: true,
    artifact: sourcePath,
    capturesReturn,
    discardsReturn,
    recommendation:
      "Patch JavaScriptObjectImpl::_callback to assign `Variant ret = obj->_callable.call(arg);` before calling godot_js_wrapper_object_set_cb_ret. Without this, synchronous JS callback return values are lost.",
  };
}

function collectWasmFiles(extraWasmFiles = []) {
  const candidates = [
    ...extraWasmFiles.map(filePath => ({
      filePath: path.resolve(filePath),
      role: "custom-built-template-wasm",
      blocking: true,
      required: true,
    })),
    {
      filePath: path.join(root, "godot-js-bridge-demo", "build", "wechatgame", "godot", "index.wasm"),
      role: "exported-wechat-wasm",
      blocking: true,
    },
    {
      filePath: path.join(root, "godot-js-bridge-demo", "build", "wechatgame", "godot", "godottsx_runtime.wasm"),
      role: "exported-wechat-dispatcher-wasm",
      blocking: true,
    },
    {
      filePath: path.join(root, "godot-js-bridge-demo", "build", "web", "index.wasm"),
      role: "exported-web-wasm",
      blocking: true,
    },
    {
      filePath: path.join(
        root,
        "godot-js-bridge-demo",
        "addons",
        "godottsx_runtime",
        "bin",
        "web",
        "release",
        "godottsx_runtime.wasm",
      ),
      role: "source-web-dispatcher-wasm",
      blocking: true,
    },
    {
      filePath: path.join(
        root,
        ".tools",
        "godot-4.6.2-src",
        "bin",
        "godot.web.template_release.wasm32.nothreads.wasm",
      ),
      role: "custom-built-template-wasm",
      blocking: true,
    },
  ];
  return uniqueCandidates(candidates).filter(
    candidate => candidate.required || (fs.existsSync(candidate.filePath) && fs.statSync(candidate.filePath).isFile()),
  );
}

function collectTemplateFiles() {
  const customBuiltTemplate = {
    filePath: path.join(
      root,
      ".tools",
      "godot-4.6.2-src",
      "bin",
      "godot.web.template_release.wasm32.nothreads.zip",
    ),
    role: "custom-built-template-zip",
    blocking: true,
  };
  const candidates = fs.existsSync(customBuiltTemplate.filePath) ? [customBuiltTemplate] : [];
  if (!defaultTemplateDir || !fs.existsSync(defaultTemplateDir)) {
    return candidates;
  }
  candidates.push(
    ...fs
    .readdirSync(defaultTemplateDir)
    .filter(name => /^web.*\.zip$/i.test(name))
      .map(name => ({
        filePath: path.join(defaultTemplateDir, name),
        role: selectedTemplateNames.has(name) ? "installed-selected-template" : "installed-advisory-template",
        blocking: selectedTemplateNames.has(name),
      })),
  );
  return uniqueCandidates(candidates);
}

function inspectWasmFile(filePath, candidateRole) {
  try {
    const bytes = fs.readFileSync(filePath);
    const sections = inspectWasmSections(bytes);
    const metadata = createSectionMetadata(sections);
    return createInspectionResult({
      artifact: filePath,
      kind: "wasm-file",
      role: candidateRole,
      size: bytes.length,
      bytes,
      sections,
      ...metadata,
    });
  } catch (error) {
    return {
      status: "failed",
      kind: "wasm-file",
      role: candidateRole,
      blocking: isBlockingRole(candidateRole),
      artifact: filePath,
      error: error && error.message ? error.message : String(error),
    };
  }
}

function inspectTemplateZip(filePath, candidateRole) {
  try {
    const entries = readZipEntries(filePath).filter(entry => /\.wasm$/i.test(entry.name));
    if (entries.length === 0) {
      return {
        status: "missing-wasm",
        kind: "template-zip",
        role: candidateRole,
        blocking: isBlockingRole(candidateRole),
        artifact: filePath,
      };
    }
    const inspectedEntries = entries.map(entry => {
      const bytes = readZipEntryBytes(filePath, entry);
      const sections = inspectWasmSections(bytes);
      const metadata = createSectionMetadata(sections);
      return createInspectionResult({
        artifact: filePath,
        kind: "template-zip-entry",
        role: candidateRole,
        entry: entry.name,
        size: bytes.length,
        bytes,
        sections,
        ...metadata,
      });
    });
    return {
      status: "inspected",
      kind: "template-zip",
      role: candidateRole,
      artifact: filePath,
      blocking: isBlockingRole(candidateRole),
      hasExceptionSection: inspectedEntries.some(entry => entry.hasExceptionSection),
      overlongCallIndirectCount: inspectedEntries.reduce((sum, entry) => sum + entry.overlongCallIndirectCount, 0),
      entries: inspectedEntries,
    };
  } catch (error) {
    return {
      status: "failed",
      kind: "template-zip",
      role: candidateRole,
      blocking: isBlockingRole(candidateRole),
      artifact: filePath,
      error: error && error.message ? error.message : String(error),
    };
  }
}

function createSectionMetadata(sections) {
  const sectionIds = sections.map(section => section.id);
  const targetFeatures = sections.flatMap(section => section.targetFeatures || []);
  const forbidden = targetFeatures.filter(feature => forbiddenTargetFeatures.has(feature.name));
  return { sectionIds, targetFeatures, forbiddenTargetFeatures: forbidden };
}

function createInspectionResult({ artifact, kind, role, entry, size, bytes, sections, sectionIds, targetFeatures, forbiddenTargetFeatures: forbidden }) {
  let overlongCallIndirect = [];
  let scanError = null;
  try {
    overlongCallIndirect = detectOverlongCallIndirect(bytes, sections);
  } catch (error) {
    scanError = error && error.message ? error.message : String(error);
  }
  return {
    status: scanError ? "failed" : "inspected",
    kind,
    role,
    blocking: isBlockingRole(role),
    artifact,
    entry,
    size,
    hasExceptionSection: sectionIds.includes(13),
    targetFeatures,
    forbiddenTargetFeatures: forbidden,
    overlongCallIndirectCount: overlongCallIndirect.length,
    overlongCallIndirect: overlongCallIndirect.slice(0, 20),
    sectionIds,
    sections,
    error: scanError,
  };
}

function inspectWasmSections(bytes) {
  if (bytes.length < 8 || bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
    throw new Error("Invalid wasm magic header.");
  }
  const sections = [];
  let offset = 8;
  while (offset < bytes.length) {
    const id = bytes[offset];
    offset += 1;
    const sizeInfo = readUnsignedLeb128(bytes, offset);
    offset = sizeInfo.offset;
    sections.push({
      id,
      name: sectionName(id),
      offset,
      size: sizeInfo.value,
      ...inspectCustomSection(bytes, offset, sizeInfo.value, id),
    });
    offset += sizeInfo.value;
  }
  return sections;
}

function inspectCustomSection(bytes, payloadOffset, payloadSize, id) {
  if (id !== 0) {
    return {};
  }
  const payloadEnd = payloadOffset + payloadSize;
  const nameLengthInfo = readUnsignedLeb128(bytes, payloadOffset);
  const nameOffset = nameLengthInfo.offset;
  const nameEnd = nameOffset + nameLengthInfo.value;
  if (nameEnd > payloadEnd) {
    return { customName: "<invalid-custom-name>" };
  }
  const customName = bytes.slice(nameOffset, nameEnd).toString("utf8");
  const result = { customName };
  if (customName === "target_features") {
    result.targetFeatures = readTargetFeatures(bytes, nameEnd, payloadEnd);
  }
  return result;
}

function readTargetFeatures(bytes, offset, endOffset) {
  const countInfo = readUnsignedLeb128(bytes, offset);
  let cursor = countInfo.offset;
  const features = [];
  for (let index = 0; index < countInfo.value && cursor < endOffset; index += 1) {
    const prefixByte = bytes[cursor];
    cursor += 1;
    const nameLengthInfo = readUnsignedLeb128(bytes, cursor);
    cursor = nameLengthInfo.offset;
    const nameEnd = cursor + nameLengthInfo.value;
    if (nameEnd > endOffset) {
      throw new Error("Invalid target_features custom section.");
    }
    features.push({
      prefix: String.fromCharCode(prefixByte),
      name: bytes.slice(cursor, nameEnd).toString("utf8"),
    });
    cursor = nameEnd;
  }
  return features;
}

function detectOverlongCallIndirect(bytes, sections) {
  const codeSection = sections.find(section => section.id === 10);
  if (!codeSection) {
    return [];
  }
  const end = codeSection.offset + codeSection.size;
  const findings = [];
  let cursor = codeSection.offset;
  const functionCount = readUnsignedLeb128WithLength(bytes, cursor, end);
  cursor = functionCount.offset;
  for (let functionIndex = 0; functionIndex < functionCount.value; functionIndex += 1) {
    const bodySize = readUnsignedLeb128WithLength(bytes, cursor, end);
    const bodyStart = bodySize.offset;
    const bodyEnd = bodyStart + bodySize.value;
    if (bodyEnd > end) {
      throw new Error("Invalid wasm function body size while scanning call_indirect.");
    }
    const instructionStart = skipLocalDeclarations(bytes, bodyStart, bodyEnd);
    scanInstructionsForCallIndirect(bytes, instructionStart, bodyEnd, functionIndex, findings);
    cursor = bodyEnd;
  }
  return findings;
}

function skipLocalDeclarations(bytes, startOffset, endOffset) {
  const localGroupCount = readUnsignedLeb128WithLength(bytes, startOffset, endOffset);
  let cursor = localGroupCount.offset;
  for (let index = 0; index < localGroupCount.value; index += 1) {
    const localCount = readUnsignedLeb128WithLength(bytes, cursor, endOffset);
    cursor = localCount.offset;
    cursor = skipValueType(bytes, cursor, endOffset);
  }
  return cursor;
}

function scanInstructionsForCallIndirect(bytes, startOffset, endOffset, functionIndex, findings) {
  let cursor = startOffset;
  while (cursor < endOffset) {
    const instructionOffset = cursor;
    const opcode = bytes[cursor];
    cursor += 1;

    if (opcode === 0x11 || opcode === 0x13) {
      const typeInfo = readUnsignedLeb128WithLength(bytes, cursor, endOffset);
      const tableInfo = readUnsignedLeb128WithLength(bytes, typeInfo.offset, endOffset);
      const typeCanonicalLength = encodeUnsignedLeb128(typeInfo.value).length;
      const tableCanonicalLength = encodeUnsignedLeb128(tableInfo.value).length;
      if (typeInfo.length > typeCanonicalLength || tableInfo.length > tableCanonicalLength) {
        findings.push({
          offset: instructionOffset,
          functionIndex,
          opcode: opcode === 0x11 ? "call_indirect" : "return_call_indirect",
          typeIndex: typeInfo.value,
          typeLebLength: typeInfo.length,
          typeCanonicalLength,
          tableIndex: tableInfo.value,
          tableLebLength: tableInfo.length,
          tableCanonicalLength,
        });
      }
      cursor = tableInfo.offset;
      continue;
    }

    cursor = skipInstructionImmediate(bytes, cursor, endOffset, opcode);
  }
}

function skipInstructionImmediate(bytes, offset, endOffset, opcode) {
  if (
    opcode === 0x00 ||
    opcode === 0x01 ||
    opcode === 0x05 ||
    opcode === 0x0b ||
    opcode === 0x0f ||
    opcode === 0x1a ||
    opcode === 0x1b ||
    opcode === 0xd1 ||
    (opcode >= 0x45 && opcode <= 0xc4) ||
    opcode === 0xd3 ||
    opcode === 0xd4
  ) {
    return offset;
  }
  if (opcode === 0x02 || opcode === 0x03 || opcode === 0x04) {
    return skipBlockType(bytes, offset, endOffset);
  }
  if (exceptionHandlingOpcodes.has(opcode)) {
    return skipExceptionHandlingImmediate(bytes, offset, endOffset, opcode);
  }
  if (opcode === 0x0c || opcode === 0x0d || opcode === 0x10 || opcode === 0x12 || (opcode >= 0x20 && opcode <= 0x26) || opcode === 0xd2) {
    return readUnsignedLeb128WithLength(bytes, offset, endOffset).offset;
  }
  if (opcode === 0x0e) {
    const targetCount = readUnsignedLeb128WithLength(bytes, offset, endOffset);
    let cursor = targetCount.offset;
    for (let index = 0; index < targetCount.value; index += 1) {
      cursor = readUnsignedLeb128WithLength(bytes, cursor, endOffset).offset;
    }
    return readUnsignedLeb128WithLength(bytes, cursor, endOffset).offset;
  }
  if (opcode === 0x1c) {
    const typeCount = readUnsignedLeb128WithLength(bytes, offset, endOffset);
    let cursor = typeCount.offset;
    for (let index = 0; index < typeCount.value; index += 1) {
      cursor = skipValueType(bytes, cursor, endOffset);
    }
    return cursor;
  }
  if (opcode >= 0x28 && opcode <= 0x3e) {
    const align = readUnsignedLeb128WithLength(bytes, offset, endOffset);
    return readUnsignedLeb128WithLength(bytes, align.offset, endOffset).offset;
  }
  if (opcode === 0x3f || opcode === 0x40) {
    return readUnsignedLeb128WithLength(bytes, offset, endOffset).offset;
  }
  if (opcode === 0x41) {
    return readSignedLeb128WithLength(bytes, offset, endOffset, 5).offset;
  }
  if (opcode === 0x42) {
    return readSignedLeb128WithLength(bytes, offset, endOffset, 10).offset;
  }
  if (opcode === 0x43) {
    return assertRange(offset + 4, endOffset);
  }
  if (opcode === 0x44) {
    return assertRange(offset + 8, endOffset);
  }
  if (opcode === 0xd0) {
    return skipValueType(bytes, offset, endOffset);
  }
  if (opcode === 0xfc) {
    return skipFcImmediate(bytes, offset, endOffset);
  }
  if (opcode === 0xd5 || opcode === 0xd6) {
    return readUnsignedLeb128WithLength(bytes, offset, endOffset).offset;
  }
  if (opcode === 0xfd) {
    return skipSimdImmediate(bytes, offset, endOffset);
  }
  if (opcode === 0xfe) {
    return skipAtomicImmediate(bytes, offset, endOffset);
  }
  throw new Error(`Unsupported wasm opcode 0x${opcode.toString(16)} while scanning call_indirect.`);
}

function skipExceptionHandlingImmediate(bytes, offset, endOffset, opcode) {
  if (opcode === 0x06) {
    return skipBlockType(bytes, offset, endOffset);
  }
  if (opcode === 0x19) {
    return offset;
  }
  if (opcode === 0x1f) {
    return skipTryTableImmediate(bytes, offset, endOffset);
  }
  return readUnsignedLeb128WithLength(bytes, offset, endOffset).offset;
}

function skipTryTableImmediate(bytes, offset, endOffset) {
  let cursor = skipBlockType(bytes, offset, endOffset);
  const catchCount = readUnsignedLeb128WithLength(bytes, cursor, endOffset);
  cursor = catchCount.offset;
  for (let index = 0; index < catchCount.value; index += 1) {
    if (cursor >= endOffset) {
      throw new Error("Unexpected end of try_table catch entry.");
    }
    const kind = bytes[cursor];
    cursor += 1;
    if (kind === 0x00 || kind === 0x01) {
      cursor = readUnsignedLeb128WithLength(bytes, cursor, endOffset).offset;
    }
    cursor = readUnsignedLeb128WithLength(bytes, cursor, endOffset).offset;
  }
  return cursor;
}

function skipSimdImmediate(bytes, offset, endOffset) {
  const subopcode = readUnsignedLeb128WithLength(bytes, offset, endOffset);
  let cursor = subopcode.offset;
  const value = subopcode.value;
  // SIMD vector loads and stores 0x00..0x0b carry memarg.
  if (value <= 0x0b || (value >= 0x54 && value <= 0x5d)) {
    cursor = skipMemoryImmediate(bytes, cursor, endOffset);
    if (value >= 0x54 && value <= 0x5b) return assertRange(cursor + 1, endOffset);
    return cursor;
  }
  // v128.const and i8x16.shuffle carry sixteen lane bytes.
  if (value === 0x0c || value === 0x0d) {
    return assertRange(cursor + 16, endOffset);
  }
  // Lane extract/replace operations carry one lane index byte.
  if (value >= 0x15 && value <= 0x22) {
    return assertRange(cursor + 1, endOffset);
  }
  // Currently assigned SIMD subopcodes in the remaining range are plain ops.
  if (value >= 0x0e && value <= 0xff) return cursor;
  throw new Error(`Unsupported wasm SIMD subopcode ${value} while scanning call_indirect.`);
}

function skipAtomicImmediate(bytes, offset, endOffset) {
  const subopcode = readUnsignedLeb128WithLength(bytes, offset, endOffset);
  if (subopcode.value === 0x03) {
    return assertRange(subopcode.offset + 1, endOffset);
  }
  if (subopcode.value <= 0x02 || (subopcode.value >= 0x10 && subopcode.value <= 0x4e)) {
    return skipMemoryImmediate(bytes, subopcode.offset, endOffset);
  }
  throw new Error(`Unsupported wasm atomic subopcode ${subopcode.value} while scanning call_indirect.`);
}

function skipMemoryImmediate(bytes, offset, endOffset) {
  const align = readUnsignedLeb128WithLength(bytes, offset, endOffset);
  return readUnsignedLeb128WithLength(bytes, align.offset, endOffset).offset;
}

function skipFcImmediate(bytes, offset, endOffset) {
  const subopcode = readUnsignedLeb128WithLength(bytes, offset, endOffset);
  let cursor = subopcode.offset;
  if (subopcode.value <= 7) {
    return cursor;
  }
  if (subopcode.value === 8 || subopcode.value === 10 || subopcode.value === 12 || subopcode.value === 14) {
    const first = readUnsignedLeb128WithLength(bytes, cursor, endOffset);
    return readUnsignedLeb128WithLength(bytes, first.offset, endOffset).offset;
  }
  if (
    subopcode.value === 9 ||
    subopcode.value === 11 ||
    subopcode.value === 13 ||
    subopcode.value === 15 ||
    subopcode.value === 16 ||
    subopcode.value === 17
  ) {
    return readUnsignedLeb128WithLength(bytes, cursor, endOffset).offset;
  }
  throw new Error(`Unsupported wasm 0xfc subopcode ${subopcode.value} while scanning call_indirect.`);
}

function skipBlockType(bytes, offset, endOffset) {
  const value = bytes[offset];
  if (value === 0x40 || isValueTypeByte(value)) {
    return assertRange(offset + 1, endOffset);
  }
  return readSignedLeb128WithLength(bytes, offset, endOffset, 5).offset;
}

function skipValueType(bytes, offset, endOffset) {
  const value = bytes[offset];
  if (isValueTypeByte(value)) {
    return assertRange(offset + 1, endOffset);
  }
  throw new Error(`Unsupported wasm value type 0x${value.toString(16)} while scanning call_indirect.`);
}

function isValueTypeByte(value) {
  return (
    value === 0x7f ||
    value === 0x7e ||
    value === 0x7d ||
    value === 0x7c ||
    value === 0x7b ||
    value === 0x70 ||
    value === 0x6f
  );
}

function readZipEntries(filePath) {
  const bytes = fs.readFileSync(filePath);
  const eocdOffset = findEndOfCentralDirectory(bytes);
  const entryCount = bytes.readUInt16LE(eocdOffset + 10);
  const centralDirectoryOffset = bytes.readUInt32LE(eocdOffset + 16);
  const entries = [];
  let offset = centralDirectoryOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (bytes.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error(`Invalid ZIP central directory header at ${offset}.`);
    }
    const method = bytes.readUInt16LE(offset + 10);
    const compressedSize = bytes.readUInt32LE(offset + 20);
    const uncompressedSize = bytes.readUInt32LE(offset + 24);
    const fileNameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const localHeaderOffset = bytes.readUInt32LE(offset + 42);
    const name = bytes.slice(offset + 46, offset + 46 + fileNameLength).toString("utf8");
    entries.push({
      name,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    offset += 46 + fileNameLength + extraLength + commentLength;
  }
  return entries;
}

function readZipEntryBytes(filePath, entry) {
  const bytes = fs.readFileSync(filePath);
  const offset = entry.localHeaderOffset;
  if (bytes.readUInt32LE(offset) !== 0x04034b50) {
    throw new Error(`Invalid ZIP local file header for ${entry.name}.`);
  }
  const fileNameLength = bytes.readUInt16LE(offset + 26);
  const extraLength = bytes.readUInt16LE(offset + 28);
  const dataOffset = offset + 30 + fileNameLength + extraLength;
  const compressed = bytes.slice(dataOffset, dataOffset + entry.compressedSize);
  if (entry.method === 0) {
    return compressed;
  }
  if (entry.method === 8) {
    return zlib.inflateRawSync(compressed);
  }
  throw new Error(`Unsupported ZIP compression method ${entry.method} for ${entry.name}.`);
}

function findEndOfCentralDirectory(bytes) {
  const minOffset = Math.max(0, bytes.length - 65557);
  for (let offset = bytes.length - 22; offset >= minOffset; offset -= 1) {
    if (bytes.readUInt32LE(offset) === 0x06054b50) {
      return offset;
    }
  }
  throw new Error("Unable to locate ZIP end of central directory.");
}

function readUnsignedLeb128(bytes, startOffset) {
  let result = 0;
  let shift = 0;
  let offset = startOffset;
  while (offset < bytes.length) {
    const byte = bytes[offset];
    offset += 1;
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result >>> 0, offset };
    }
    shift += 7;
  }
  throw new Error("Unexpected end of unsigned LEB128.");
}

function readUnsignedLeb128WithLength(bytes, startOffset, endOffset = bytes.length) {
  let result = 0;
  let shift = 0;
  let offset = startOffset;
  while (offset < endOffset) {
    const byte = bytes[offset];
    offset += 1;
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result >>> 0, offset, length: offset - startOffset };
    }
    shift += 7;
  }
  throw new Error("Unexpected end of unsigned LEB128.");
}

function readSignedLeb128WithLength(bytes, startOffset, endOffset = bytes.length, maxBytes = 10) {
  let result = 0;
  let shift = 0;
  let offset = startOffset;
  let byte = 0;
  while (offset < endOffset && offset - startOffset < maxBytes) {
    byte = bytes[offset];
    offset += 1;
    result |= (byte & 0x7f) << shift;
    shift += 7;
    if ((byte & 0x80) === 0) {
      if (shift < 32 && (byte & 0x40) !== 0) {
        result |= ~0 << shift;
      }
      return { value: result, offset, length: offset - startOffset };
    }
  }
  throw new Error("Unexpected end of signed LEB128.");
}

function encodeUnsignedLeb128(value) {
  const encoded = [];
  let remaining = value >>> 0;
  do {
    let byte = remaining & 0x7f;
    remaining >>>= 7;
    if (remaining !== 0) {
      byte |= 0x80;
    }
    encoded.push(byte);
  } while (remaining !== 0);
  return encoded;
}

function assertRange(offset, endOffset) {
  if (offset > endOffset) {
    throw new Error("Invalid wasm instruction immediate length.");
  }
  return offset;
}

function sectionName(id) {
  return (
    {
      0: "custom",
      1: "type",
      2: "import",
      3: "function",
      4: "table",
      5: "memory",
      6: "global",
      7: "export",
      8: "start",
      9: "element",
      10: "code",
      11: "data",
      12: "data-count",
      13: "exception",
    }[id] || `unknown-${id}`
  );
}

function isBlockingRole(role) {
  return role !== "installed-advisory-template";
}

function isOverlongCallIndirectBlockingRole(role) {
  return /dispatcher/i.test(String(role || ""));
}

function uniqueCandidates(values) {
  const seen = new Set();
  return values.filter(candidate => {
    const key = path.resolve(candidate.filePath).toLowerCase();
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

if (require.main === module) {
  main();
}

module.exports = {
  detectOverlongCallIndirect,
  inspectWasmFile,
  inspectWasmSections,
};
