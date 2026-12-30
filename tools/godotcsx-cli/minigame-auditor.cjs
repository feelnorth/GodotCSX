'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { unpackPck } = require('../../stage0/web/editor/pck-tools.cjs');
const { getPlatformSpec, isLikelyRealSecretAppId } = require('./minigame-platforms.cjs');
const { inspectRpkArchive } = require('./rpk-builder.cjs');

const BYTES_PER_MB = 1048576;
const toMB = bytes => Number((bytes / BYTES_PER_MB).toFixed(4));

const DEFAULT_QUOTAS_MB = Object.freeze({
  maxMainPackageMB: 4.0,
  maxSubpackageMB: 20.0,
  maxTotalPackageMB: 30.0,
  largeUncompressedTextureWarnMB: 0.5,
});

function sumDirBytes(dirPath) {
  let total = 0;
  if (!dirPath || !fs.existsSync(dirPath)) return 0;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) total += sumDirBytes(full);
    else if (entry.isFile()) total += fs.statSync(full).size;
  }
  return total;
}

function classifyPckEntry(relPath) {
  const lower = String(relPath).toLowerCase();
  const ext = path.extname(lower);
  if (ext === '.dll' || ext === '.gz' || lower.includes('/runtime/') || lower.includes('bcl-bundle')) return 'managed_runtime';
  if (['.png', '.jpg', '.jpeg', '.webp', '.svg', '.ctex', '.stex', '.ktx', '.dds', '.exr'].includes(ext)) return 'textures';
  if (['.wav', '.ogg', '.mp3', '.sample'].includes(ext)) return 'audio';
  if (['.tscn', '.scn', '.tres', '.res', '.mesh', '.glb', '.gltf'].includes(ext)) return 'scenes_and_3d';
  if (['.ttf', '.otf', '.woff', '.woff2', '.fontdata'].includes(ext)) return 'fonts';
  if (['.json', '.cfg', '.txt', '.gd', '.cs', '.gdshader'].includes(ext)) return 'scripts_and_config';
  return 'other';
}

function detectForbiddenPckEntry(relPath, contentBuf) {
  const norm = String(relPath).replace(/\\/g, '/');
  const lower = norm.toLowerCase();
  if (lower.endsWith('.pdb')) return 'debug_symbols_pdb';
  if (lower.endsWith('.keystore') || lower.endsWith('.jks') || lower.endsWith('.key') || lower.endsWith('.pem') || lower.endsWith('.idsig')) {
    return 'secret_signing_key';
  }
  if (lower.endsWith('.rpk')) {
    return 'nested_rpk_artifact';
  }
  if (lower.startsWith('libs/godotcsx/') || lower.includes('/libs/godotcsx/')) {
    return 'standalone_toolchain_leak';
  }
  if (lower.endsWith('.nupkg') || lower === 'nuget.config') {
    return 'nuget_artifact_leak';
  }
  if (/(^|\/)(obj|bin)\//i.test(norm) && !lower.startsWith('.godotcsx/bin/')) {
    return 'build_intermediate_dir';
  }
  if (lower.endsWith('.csproj') || lower.endsWith('.sln')) {
    return 'project_build_file';
  }
  if (lower.endsWith('.cs')) {
    // Allow tiny compiled script resource markers (<= 256 bytes, starting with "// GodotCSX compiled script:")
    const text = contentBuf.toString('utf8');
    const isStub = contentBuf.length <= 256 && text.startsWith('// GodotCSX compiled script:');
    if (!isStub) {
      return 'raw_csharp_source';
    }
  }
  return null;
}

// Parse both Godot 4 v2 and v3 GDPC binary headers cleanly.
function unpackGodotPck(pckPath) {
  const buf = fs.readFileSync(pckPath);
  if (buf.length < 40 || buf.toString('ascii', 0, 4) !== 'GDPC') {
    throw new Error(`Invalid Godot GDPC header in ${pckPath}`);
  }
  const version = buf.readUInt32LE(4);
  if (version === 3) {
    return unpackPck(buf);
  }
  if (version === 2) {
    const flags = buf.readUInt32LE(20);
    const fileBase = Number(buf.readBigUInt64LE(24));
    // Version 2: header is 4+4+4+4+4+4+8+64 = 96 bytes; directory starts at offset 96.
    let offset = 96;
    const count = buf.readUInt32LE(offset);
    offset += 4;
    const files = new Map();
    for (let i = 0; i < count; i++) {
      const nameLen = buf.readUInt32LE(offset);
      offset += 4;
      const name = buf.toString('utf8', offset, offset + nameLen).replace(/\x00+$/, '');
      offset += nameLen;
      const relOrAbs = Number(buf.readBigUInt64LE(offset));
      const start = (flags & 2) ? (fileBase + relOrAbs) : relOrAbs;
      const size = Number(buf.readBigUInt64LE(offset + 8));
      offset += 36;
      files.set(name, buf.subarray(start, Math.min(buf.length, start + size)));
    }
    return files;
  }
  throw new Error(`Unsupported Godot PCK format version ${version} in ${pckPath}`);
}

function inspectPckBinary(pckPath) {
  const pckSizeBytes = fs.statSync(pckPath).size;
  const entries = unpackGodotPck(pckPath);
  const allFiles = [];
  const categoryBytes = new Map();
  const forbiddenFiles = [];
  let totalPayloadBytes = 0;

  for (const [relPath, buf] of entries.entries()) {
    const sz = buf.length;
    totalPayloadBytes += sz;
    const category = classifyPckEntry(relPath);
    categoryBytes.set(category, (categoryBytes.get(category) || 0) + sz);
    allFiles.push({
      path: relPath,
      category,
      sizeMB: toMB(sz),
      _bytes: sz,
    });
    const forbiddenReason = detectForbiddenPckEntry(relPath, buf);
    if (forbiddenReason) {
      forbiddenFiles.push({
        path: relPath,
        reason: forbiddenReason,
        sizeMB: toMB(sz),
      });
    }
  }

  allFiles.sort((a, b) => b._bytes - a._bytes || a.path.localeCompare(b.path));
  const top10 = allFiles.slice(0, 10).map(f => ({
    path: f.path,
    category: f.category,
    sizeMB: f.sizeMB,
    sharePercent: totalPayloadBytes > 0 ? Number(((f._bytes / totalPayloadBytes) * 100).toFixed(2)) : 0,
  }));

  const categories = [];
  for (const [cat, bytes] of [...categoryBytes.entries()].sort((a, b) => b[1] - a[1])) {
    categories.push({
      category: cat,
      sizeMB: toMB(bytes),
      sharePercent: totalPayloadBytes > 0 ? Number(((bytes / totalPayloadBytes) * 100).toFixed(2)) : 0,
    });
  }

  return {
    pckPath,
    pckFileSizeMB: toMB(pckSizeBytes),
    totalPayloadMB: toMB(totalPayloadBytes),
    entryCount: entries.size,
    top10LargestFiles: top10,
    categoryBreakdown: categories,
    forbiddenFiles,
  };
}

function inspectProjectTextures(projectDir, warnThresholdMB = DEFAULT_QUOTAS_MB.largeUncompressedTextureWarnMB) {
  const projectGodotPath = path.join(projectDir, 'project.godot');
  let importEtc2Astc = false;
  let etc2SettingExplicit = false;

  if (fs.existsSync(projectGodotPath)) {
    const text = fs.readFileSync(projectGodotPath, 'utf8');
    const match = text.match(/^\s*textures\/vram_compression\/import_etc2_astc\s*=\s*(true|false)\s*$/m);
    if (match) {
      etc2SettingExplicit = true;
      importEtc2Astc = match[1] === 'true';
    }
  }

  const vramCompressedTextures = [];
  const largeUncompressedTextures = [];
  const skipDirs = new Set(['.godot', '.godotcsx', 'bin', 'obj', 'build', 'dist', 'node_modules', '.git', 'addons']);

  function walk(dir, prefix) {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, ent.name);
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (skipDirs.has(ent.name) || ent.name.startsWith('.')) continue;
        walk(full, rel);
      } else if (ent.isFile()) {
        const lower = ent.name.toLowerCase();
        if (lower.endsWith('.import')) {
          const content = fs.readFileSync(full, 'utf8');
          const isTexImporter = /importer\s*=\s*"texture"/i.test(content) || /type\s*=\s*"CompressedTexture2D"/i.test(content);
          if (!isTexImporter) continue;
          const modeMatch = content.match(/compress\/mode\s*=\s*(\d+)/);
          const compressMode = modeMatch ? Number(modeMatch[1]) : 0;
          const sourceResPath = `res://${rel.slice(0, -'.import'.length)}`;
          if (compressMode === 2) {
            vramCompressedTextures.push({
              path: sourceResPath,
              importFile: `res://${rel}`,
              compressMode,
            });
          } else if (compressMode === 0) {
            const imgPath = full.slice(0, -'.import'.length);
            if (fs.existsSync(imgPath)) {
              const fileMB = toMB(fs.statSync(imgPath).size);
              if (fileMB >= warnThresholdMB) {
                largeUncompressedTextures.push({
                  path: sourceResPath,
                  fileSizeMB: fileMB,
                  estimatedVramMB: Number((fileMB * 4.0).toFixed(4)),
                  compressMode,
                });
              }
            }
          }
        } else if (['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tga'].includes(path.extname(lower))) {
          const fileMB = toMB(fs.statSync(full).size);
          const hasImport = fs.existsSync(`${full}.import`);
          if (!hasImport && fileMB >= warnThresholdMB) {
            largeUncompressedTextures.push({
              path: `res://${rel}`,
              fileSizeMB: fileMB,
              estimatedVramMB: Number((fileMB * 4.0).toFixed(4)),
              compressMode: 0,
            });
          }
        }
      }
    }
  }
  walk(projectDir, '');

  const blackTextureRisk = vramCompressedTextures.length > 0 && !importEtc2Astc;
  return {
    importEtc2Astc,
    etc2SettingExplicit,
    vramCompressedCount: vramCompressedTextures.length,
    vramCompressedTextures,
    blackTextureRisk,
    largeUncompressedCount: largeUncompressedTextures.length,
    largeUncompressedTextures,
  };
}

function locateMiniGameDir(projectDir, explicitMiniGameDir, platformSpec) {
  if (explicitMiniGameDir) return path.resolve(explicitMiniGameDir);
  const sub = platformSpec ? platformSpec.outputSubdir : 'wechat-minigame';
  const cfgFile = platformSpec && platformSpec.family === 'quickgame-rpk' ? 'manifest.json' : 'game.json';
  const candidates = [
    path.join(projectDir, 'build', sub, sub),
    path.join(projectDir, 'build', sub),
    path.join(projectDir, 'dist', sub, sub),
    path.join(projectDir, 'dist', sub),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, cfgFile))) return c;
  }
  return candidates[0];
}

function locatePckFile(miniGameDir, explicitPck) {
  if (explicitPck && fs.existsSync(explicitPck)) return path.resolve(explicitPck);
  const candidates = [
    path.join(miniGameDir, 'subpackage', 'assets', 'godot.pck.bin.txt'),
    path.join(miniGameDir, 'subpackage', 'assets', 'godot.pck'),
    path.join(miniGameDir, 'godot.pck'),
    path.join(path.dirname(miniGameDir), 'remote-cdn', 'godot.pck'),
    path.join(path.dirname(miniGameDir), 'web', 'godot.pck'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function auditMiniGamePackage(options) {
  const tStart = Date.now();
  const projectDir = path.resolve(String(options.project || ''));
  const platformSpec = getPlatformSpec(options.platform || 'wechat');
  const platform = platformSpec.id;
  const maxMainMB = Number(options.maxMainMB ?? platformSpec.quotasMB.maxMainPackageMB);
  const maxSubMB = Number(options.maxSubpackageMB ?? platformSpec.quotasMB.maxSubpackageMB);
  const maxTotalMB = Number(options.maxTotalMB ?? platformSpec.quotasMB.maxTotalPackageMB);

  if (!options.project || !fs.existsSync(projectDir)) {
    throw new Error(`Invalid --project directory: ${projectDir}`);
  }

  const miniGameDir = locateMiniGameDir(projectDir, options.minigameDir, platformSpec);
  const errors = [];
  const warnings = [];

  // 1. Package Quota & Platform Config Audit (100% MB)
  let quotaAudit = {
    checked: false,
    miniGameDir,
    mainPackageMB: 0,
    subpackages: [],
    maxSubpackageMB: 0,
    totalPackageMB: 0,
    limitsMB: { maxMainPackageMB: maxMainMB, maxSubpackageMB: maxSubMB, maxTotalPackageMB: maxTotalMB },
    passed: false,
  };

  let rpkAudit = null;
  const primaryManifestFile = platformSpec.family === 'quickgame-rpk' ? 'manifest.json' : 'game.json';
  const primaryManifestPath = path.join(miniGameDir, primaryManifestFile);

  if (!fs.existsSync(primaryManifestPath)) {
    errors.push({
      code: 'MINIGAME_DIR_MISSING',
      message: `${platformSpec.displayName} directory or ${primaryManifestFile} not found: ${miniGameDir}`,
    });
  } else {
    const manifestJson = JSON.parse(fs.readFileSync(primaryManifestPath, 'utf8'));
    const subSpecs = Array.isArray(manifestJson.subpackages) ? manifestJson.subpackages : [];
    const subResults = [];
    let subTotalBytes = 0;
    let maxSubBytes = 0;

    for (const sp of subSpecs) {
      if (platformSpec.lowercaseSubpackages && /[A-Z]/.test(String(sp.root || '') + String(sp.name || ''))) {
        errors.push({
          code: 'UPPERCASE_SUBPACKAGE_PATH',
          message: `Platform '${platform}' requires lowercase subpackage names/roots: ${sp.name} (${sp.root})`,
        });
      }
      const spRoot = path.join(miniGameDir, String(sp.root || ''));
      const spBytes = sumDirBytes(spRoot);
      subTotalBytes += spBytes;
      if (spBytes > maxSubBytes) maxSubBytes = spBytes;
      const spMB = toMB(spBytes);
      const spPassed = spMB <= maxSubMB;
      subResults.push({
        name: sp.name || sp.root,
        root: sp.root,
        sizeMB: spMB,
        limitMB: maxSubMB,
        passed: spPassed,
      });
      if (!spPassed) {
        errors.push({
          code: 'SUBPACKAGE_QUOTA_EXCEEDED',
          message: `Subpackage '${sp.name}' (${spMB} MB) exceeds ${maxSubMB.toFixed(4)} MB limit for ${platform}.`,
        });
      }
    }

    const totalBytes = sumDirBytes(miniGameDir);
    const mainBytes = Math.max(0, totalBytes - subTotalBytes);
    const mainMB = toMB(mainBytes);
    const totalMB = toMB(totalBytes);

    const mainOk = mainMB <= maxMainMB;
    const totalOk = totalMB <= maxTotalMB;
    const allSubsOk = subResults.every(s => s.passed);

    if (!mainOk) {
      errors.push({
        code: 'MAIN_PACKAGE_QUOTA_EXCEEDED',
        message: `Main package (${mainMB} MB) exceeds ${maxMainMB.toFixed(4)} MB limit for ${platform}.`,
      });
    }
    if (!totalOk) {
      errors.push({
        code: 'TOTAL_PACKAGE_QUOTA_EXCEEDED',
        message: `Total package (${totalMB} MB) exceeds ${maxTotalMB.toFixed(4)} MB limit for ${platform}.`,
      });
    }

    // Platform-specific config file & secret/AppID leak verification
    const cfgPath = path.join(miniGameDir, platformSpec.configFile);
    if (fs.existsSync(cfgPath)) {
      try {
        const cfgObj = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        const appidVal = cfgObj.appid || cfgObj.appId || '';
        if (appidVal && isLikelyRealSecretAppId(appidVal)) {
          errors.push({
            code: 'REAL_APPID_LEAK',
            message: `Detected likely real non-placeholder AppID in ${platformSpec.configFile}. Use placeholder '${platformSpec.placeholderAppId}' in repository/shared builds.`,
          });
        }
      } catch (e) {
        errors.push({
          code: 'INVALID_PLATFORM_CONFIG',
          message: `Failed to parse ${platformSpec.configFile}: ${e.message}`,
        });
      }
    } else if (platformSpec.family === 'minigame' && platformSpec.configFile === 'mini.project.json') {
      errors.push({
        code: 'PLATFORM_CONFIG_MISSING',
        message: `Missing required ${platformSpec.configFile} for ${platformSpec.displayName}.`,
      });
    }

    if (platformSpec.extraConfigFile && !fs.existsSync(path.join(miniGameDir, platformSpec.extraConfigFile))) {
      errors.push({
        code: 'PLATFORM_EXTRA_CONFIG_MISSING',
        message: `Missing required ${platformSpec.extraConfigFile} for ${platformSpec.displayName}.`,
      });
    }

    // Scan output directory for leaked .pem / .key / .keystore / .pdb files
    (function scanSecretFiles(dir, relPrefix) {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
        if (ent.isDirectory()) scanSecretFiles(full, rel);
        else if (ent.isFile() && /\.(pem|key|keystore|jks|pdb)$/i.test(ent.name)) {
          errors.push({
            code: 'FORBIDDEN_FILE_IN_MINIGAME_DIR',
            message: `Forbidden secret/debug file found in package directory: ${rel}`,
          });
        }
      }
    })(miniGameDir, '');

    // QuickGame .rpk signature & structure audit
    if (platformSpec.family === 'quickgame-rpk') {
      const parentDir = path.dirname(miniGameDir);
      let rpkPath = options.rpkPath ? path.resolve(options.rpkPath) : null;
      if (!rpkPath && fs.existsSync(parentDir)) {
        const found = fs.readdirSync(parentDir).find(n => n.toLowerCase().endsWith('.rpk'));
        if (found) rpkPath = path.join(parentDir, found);
      }
      if (!rpkPath || !fs.existsSync(rpkPath)) {
        errors.push({
          code: 'RPK_ARCHIVE_MISSING',
          message: `Missing signed .rpk archive for QuickGame platform '${platform}' in ${parentDir}.`,
        });
      } else {
        rpkAudit = inspectRpkArchive(rpkPath);
        if (!rpkAudit.passed) {
          errors.push({
            code: 'RPK_SIGNATURE_OR_LAYOUT_INVALID',
            message: `QuickGame .rpk archive failed structure/signature audit: ${rpkPath}`,
          });
        }
      }
    }

    quotaAudit = {
      checked: true,
      miniGameDir,
      mainPackageMB: mainMB,
      subpackages: subResults,
      maxSubpackageMB: toMB(maxSubBytes),
      totalPackageMB: totalMB,
      limitsMB: { maxMainPackageMB: maxMainMB, maxSubpackageMB: maxSubMB, maxTotalPackageMB: maxTotalMB },
      mainPackagePassed: mainOk,
      subpackagesPassed: allSubsOk,
      totalPackagePassed: totalOk,
      passed: mainOk && allSubsOk && totalOk,
    };
  }

  // 2. Godot 4 GDPC .pck Binary Inspection (Top-10 MB + Category Breakdown + Forbidden Files)
  const pckPath = locatePckFile(miniGameDir, options.pckPath);
  let pckAudit = {
    checked: false,
    pckPath: null,
    pckFileSizeMB: 0,
    totalPayloadMB: 0,
    entryCount: 0,
    top10LargestFiles: [],
    categoryBreakdown: [],
    forbiddenFiles: [],
    passed: false,
  };

  if (!pckPath) {
    warnings.push({
      code: 'PCK_NOT_FOUND',
      message: `No GDPC .pck archive found inside ${miniGameDir} (skipping binary unpack).`,
    });
  } else {
    const inspected = inspectPckBinary(pckPath);
    for (const f of inspected.forbiddenFiles) {
      errors.push({
        code: 'FORBIDDEN_FILE_IN_PCK',
        message: `Forbidden file in .pck (${f.reason}): ${f.path} (${f.sizeMB} MB)`,
      });
    }
    pckAudit = {
      checked: true,
      ...inspected,
      passed: inspected.forbiddenFiles.length === 0,
    };
  }

  // 3. Mobile / WebGL2 VRAM Compressed Texture (import_etc2_astc) Black-Box & Large Uncompressed VRAM Check
  const textureAudit = inspectProjectTextures(projectDir, options.largeTextureWarnMB);
  if (textureAudit.blackTextureRisk) {
    errors.push({
      code: 'VRAM_COMPRESSED_WITHOUT_ETC2_ASTC',
      message: `Found ${textureAudit.vramCompressedCount} VRAM Compressed texture(s) while project.godot has textures/vram_compression/import_etc2_astc=false (will render black blocks on mobile/WebGL2!).`,
    });
  }
  for (const tex of textureAudit.largeUncompressedTextures) {
    warnings.push({
      code: 'LARGE_UNCOMPRESSED_TEXTURE_VRAM',
      message: `Large uncompressed texture ${tex.path} (${tex.fileSizeMB} MB on disk, ~${tex.estimatedVramMB} MB VRAM). Consider VRAM compression with import_etc2_astc=true.`,
    });
  }

  const passed = errors.length === 0;
  return {
    schemaVersion: 1,
    platform,
    family: platformSpec.family,
    unitStandard: 'MB (1 MB = 1,048,576 bytes), ms',
    passed,
    elapsedMs: Date.now() - tStart,
    errorCount: errors.length,
    warningCount: warnings.length,
    errors,
    warnings,
    quotaAudit,
    rpkAudit,
    pckAudit,
    textureAudit,
  };
}

module.exports = {
  DEFAULT_QUOTAS_MB,
  unpackGodotPck,
  inspectPckBinary,
  inspectProjectTextures,
  auditMiniGamePackage,
};
