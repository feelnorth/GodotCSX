#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const checkerPath = path.resolve(__dirname, "check-wechat-wasm-compatibility.cjs");
const { inspectWasmSections } = require(checkerPath);

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error("Usage: node inspect-wasm-sections.cjs <file.wasm> [...]");
  process.exit(2);
}

const results = files.map(filePath => {
  const bytes = fs.readFileSync(filePath);
  const sections = inspectWasmSections(bytes);
  const targetFeatures = sections
    .filter(section => section.customName === "target_features")
    .flatMap(section => section.targetFeatures || []);
  return {
    path: path.resolve(filePath),
    size: bytes.length,
    sectionIds: sections.map(section => section.id),
    exceptionSections: sections.filter(section => section.id === 13),
    targetFeatures,
  };
});

console.log(JSON.stringify(results, null, 2));
