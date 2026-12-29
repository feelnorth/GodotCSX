'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const NEW_CLI_PATH = path.join(REPO_ROOT, 'tools', 'godotcsx-cli', 'godotcsx-cli.cjs');
const LEGACY_CLI_PATH = path.join(REPO_ROOT, 'tools', 'godotcsx-cli.cjs');
const PACKAGE_JSON_PATH = path.join(REPO_ROOT, 'package.json');
const EDITOR_ADDON_DIR = path.join(REPO_ROOT, 'sdk', 'addons', 'godotcsx_editor');

const cli = require(NEW_CLI_PATH);
const legacyCli = require(LEGACY_CLI_PATH);
const { WEB_H5_CHANNELS, ALL_CHANNELS, normalizeWebH5Options } = require(path.join(REPO_ROOT, 'tools', 'godotcsx-cli', 'web-h5-packager.cjs'));
const { auditMiniGamePackage, inspectPckBinary, inspectProjectTextures } = require(path.join(REPO_ROOT, 'tools', 'godotcsx-cli', 'minigame-auditor.cjs'));
const { buildZipBuffer, listZipEntryNames } = require(path.join(REPO_ROOT, 'tools', 'godotcsx-cli', 'zip-builder.cjs'));
const { packPckV3 } = require('./pck-tools.cjs');

test('STAGE3-004 root package.json exposes godotcsx bin & npm script and legacy tools/godotcsx-cli.cjs preserves exports while delegating Stage 3 commands', () => {
  assert.ok(fs.existsSync(PACKAGE_JSON_PATH), 'Missing root package.json');
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8'));
  assert.equal(pkg.bin.godotcsx, './tools/godotcsx-cli/godotcsx-cli.cjs');
  assert.equal(pkg.scripts.godotcsx, 'node tools/godotcsx-cli/godotcsx-cli.cjs');

  // Legacy exports preserved 100%
  assert.equal(typeof legacyCli.initCommercialProject, 'function');
  assert.equal(typeof legacyCli.syncAddon, 'function');
  assert.equal(typeof legacyCli.checkCommercialProject, 'function');
  assert.equal(typeof legacyCli.sanitizeIdentifier, 'function');

  // Stage 3 CLI exposes full 13+ subcommand matrix
  assert.equal(cli.STAGE3_SUBCOMMANDS.length, 14);
  for (const sub of [
    'init', 'install-runtime', 'upgrade', 'doctor', 'new-script', 'build', 'codegen',
    'export-windows', 'export-android', 'export-web-h5', 'export-minigame',
    'hotupdate-build', 'audit-minigame', 'open-devtools',
  ]) {
    assert.ok(cli.STAGE3_SUBCOMMANDS.includes(sub), `Missing subcommand: ${sub}`);
  }

  // Legacy entry point seamlessly delegates Stage 3 commands like doctor --json
  const res = cp.spawnSync(process.execPath, [LEGACY_CLI_PATH, 'doctor', '--json'], { encoding: 'utf8' });
  assert.equal(res.status, 0, `Legacy wrapper delegation failed:\n${res.stderr}`);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.command, 'doctor');
  assert.ok(parsed.unitStandard.includes('MB'));
});

test('STAGE3-004 init --with-starter creates zero-MonoWasmHost .NET 10 project, VS Code F5 CoreCLR launch/tasks, bloat-free presets, and upgrade/install-runtime ownership protection', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-s304-init-'));
  try {
    const projDir = path.join(tmp, 'StarterApp');
    const initRes = cli.cmdInit({ project: projDir, name: 'StarterApp', withStarter: true });
    assert.equal(initRes.status, 'initialized');
    assert.equal(initRes.assemblyName, 'StarterApp');

    const pgText = fs.readFileSync(path.join(projDir, 'project.godot'), 'utf8');
    assert.ok(pgText.includes('res://addons/godotcsx_editor/plugin.cfg'), 'Editor plugin must be enabled by default');
    assert.ok(pgText.includes('textures/vram_compression/import_etc2_astc=true'), 'import_etc2_astc must default to true');
    assert.ok(pgText.includes('run/main_scene="res://scenes/starter_3d.tscn"'), 'Starter main scene must be configured');
    assert.ok(!pgText.includes('MonoWasmHost'), 'Zero MonoWasmHost allowed in Stage 3');

    const starterTscn = fs.readFileSync(path.join(projDir, 'scenes', 'starter_3d.tscn'), 'utf8');
    assert.ok(!starterTscn.includes('MonoWasmHost'), 'Starter scene must not contain MonoWasmHost');

    // VS Code launch.json & tasks.json CoreCLR F5 check
    const launch = JSON.parse(fs.readFileSync(path.join(projDir, '.vscode', 'launch.json'), 'utf8'));
    const tasks = JSON.parse(fs.readFileSync(path.join(projDir, '.vscode', 'tasks.json'), 'utf8'));
    const f5Cfg = launch.configurations.find(c => c.request === 'launch');
    assert.ok(f5Cfg, 'Missing launch configuration in .vscode/launch.json');
    assert.equal(f5Cfg.type, 'coreclr');
    assert.equal(f5Cfg.preLaunchTask, 'godotcsx: build');
    assert.ok(Array.isArray(f5Cfg.args) && f5Cfg.args.includes('--path'));
    const buildTask = tasks.tasks.find(t => t.label === 'godotcsx: build');
    assert.ok(buildTask && buildTask.command === 'node' && buildTask.args.includes('build'));

    // Managed bloat-free export_presets.cfg (Windows, Android, Web)
    const presets = fs.readFileSync(path.join(projDir, 'export_presets.cfg'), 'utf8');
    assert.ok(presets.includes('name="Windows Desktop"'));
    assert.ok(presets.includes('name="Android"'));
    assert.ok(presets.includes('name="Web"'));
    assert.ok(presets.includes('*.pdb') && presets.includes('*.keystore') && presets.includes('*.jks') && presets.includes('*.idsig'));
    assert.ok(presets.includes('bin/**') && presets.includes('obj/**') && presets.includes('.godotcsx/**'));

    // godotcsx.minigame.json placeholder AppID
    const mgCfg = JSON.parse(fs.readFileSync(path.join(projDir, 'godotcsx.minigame.json'), 'utf8'));
    assert.equal(mgCfg.wechat.appId, 'touristappid');

    // install-runtime managed ownership protection negative & --force override
    const gdextPath = path.join(projDir, 'addons', 'godotcsx_runtime', 'godotcsx_runtime.gdextension');
    fs.appendFileSync(gdextPath, '\n# custom-user-edit\n', 'utf8');
    assert.throws(
      () => cli.cmdInstallRuntime({ project: projDir, platforms: 'host', force: false }),
      /Refusing to overwrite/i
    );
    const forced = cli.cmdInstallRuntime({ project: projDir, platforms: 'host', force: true });
    assert.ok(forced.installedCount >= 1);

    // new-script + codegen (skipBuild for fast unit test) + upgrade (--dry-run & apply) preserving user scripts
    const nsRes = cli.cmdNewScript({ project: projDir, name: 'EnemyTurret', base: 'CharacterBody3D' });
    assert.ok(fs.existsSync(nsRes.filePath));
    const scriptText = fs.readFileSync(nsRes.filePath, 'utf8');
    assert.ok(scriptText.includes('public partial class EnemyTurret : CharacterBody3D'));
    assert.ok(scriptText.includes('[Export]') && scriptText.includes('_Ready') && scriptText.includes('_Process'));

    const cgRes = cli.cmdCodegen({ project: projDir, skipBuild: true });
    assert.ok(cgRes.sceneCount >= 1);
    const genText = fs.readFileSync(cgRes.generatedFile, 'utf8');
    assert.ok(genText.includes('public static class SceneNodes'));
    assert.ok(genText.includes('GetStarterHero3D(Node root)'));
    assert.ok(genText.includes('HudLayer/StatusLabel'));

    const customMarker = '// USER_CUSTOM_LOGIC_KEEP_ME';
    fs.appendFileSync(nsRes.filePath, `\n${customMarker}\n`, 'utf8');
    const upDry = cli.cmdUpgrade({ project: projDir, dryRun: true });
    assert.equal(upDry.dryRun, true);
    const upReal = cli.cmdUpgrade({ project: projDir, dryRun: false });
    assert.equal(upReal.userScriptsPreserved, true);
    assert.ok(fs.readFileSync(nsRes.filePath, 'utf8').includes(customMarker), 'upgrade must preserve user scripts 100%');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('STAGE3-004 Web H5 channel specs, pure-Node ZIP builder, MSBuild error parser, and open-devtools --dry-run work offline', () => {
  assert.deepEqual(ALL_CHANNELS, ['standard', 'itch', 'poki', 'discord', 'telegram']);
  for (const ch of ALL_CHANNELS) {
    const norm = normalizeWebH5Options({ channel: ch, maxDpr: 2, scaleMode: 'responsive' });
    assert.equal(norm.channel, ch);
    assert.equal(norm.maxDpr, 2);
    assert.ok(WEB_H5_CHANNELS[ch].displayName.length > 0);
  }
  assert.throws(() => normalizeWebH5Options({ channel: 'invalid-ch' }), /Unsupported Web H5 channel/);

  // Pure-Node ZIP round-trip
  const zipBuf = buildZipBuffer([
    { name: 'index.html', data: Buffer.from('<!doctype html><html><body>Hello GodotCSX</body></html>') },
    { name: 'h5-config.json', data: Buffer.from('{"channel":"itch","strictCspZeroInline":true}') },
  ]);
  const names = listZipEntryNames(zipBuf);
  assert.deepEqual(names, ['index.html', 'h5-config.json']);

  // MSBuild diagnostic parser extracts file, line, column, code & message
  const sampleErr = 'E:\\proj\\scripts\\Broken.cs(42,17): error CS1002: ; expected [E:\\proj\\Game.csproj]\n';
  const diags = cli.parseMsbuildDiagnostics(sampleErr);
  assert.equal(diags.length, 1);
  assert.equal(diags[0].line, 42);
  assert.equal(diags[0].column, 17);
  assert.equal(diags[0].code, 'CS1002');

  // open-devtools --dry-run never launches GUI and reports structured plan
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-s304-dt-'));
  try {
    const dt = cli.cmdOpenDevTools({ project: tmp, platform: 'wechat', dryRun: true });
    assert.equal(dt.dryRun, true);
    assert.equal(dt.platform, 'wechat');
    assert.ok(Array.isArray(dt.launchArgs) && dt.launchArgs.includes('--project'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('STAGE3-004 audit-minigame checks MB quotas, unpacks GDPC .pck Top-10 MB, rejects leaked .pdb/obj/raw .cs, and catches import_etc2_astc=false VRAM black-box risk', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-s304-audit-'));
  try {
    const projDir = path.join(tmp, 'Proj');
    const mgDir = path.join(tmp, 'wechat-minigame');
    fs.mkdirSync(path.join(projDir, 'textures'), { recursive: true });
    fs.mkdirSync(path.join(mgDir, 'subpackage', 'godot'), { recursive: true });
    fs.mkdirSync(path.join(mgDir, 'subpackage', 'assets'), { recursive: true });

    // Clean project with import_etc2_astc=true
    fs.writeFileSync(path.join(projDir, 'project.godot'), 'config_version=5\n[rendering]\ntextures/vram_compression/import_etc2_astc=true\n', 'utf8');
    fs.writeFileSync(path.join(projDir, 'textures', 'hero.png'), Buffer.alloc(4096, 1));
    fs.writeFileSync(path.join(projDir, 'textures', 'hero.png.import'), '[remap]\nimporter="texture"\ntype="CompressedTexture2D"\n[params]\ncompress/mode=2\n', 'utf8');

    // Clean MiniGame package & GDPC v3 .pck
    fs.writeFileSync(path.join(mgDir, 'game.json'), JSON.stringify({
      deviceOrientation: 'landscape',
      subpackages: [
        { name: 'godot', root: 'subpackage/godot/' },
        { name: 'assets', root: 'subpackage/assets/' },
      ],
    }), 'utf8');
    fs.writeFileSync(path.join(mgDir, 'game.js'), '// main\n', 'utf8');
    fs.writeFileSync(path.join(mgDir, 'subpackage', 'godot', 'godot.wasm.br'), Buffer.alloc(1024 * 128, 7));

    const cleanPck = packPckV3(new Map([
      ['project.godot', Buffer.from('config_version=5\n')],
      ['scripts/Hero.cs', Buffer.from('// GodotCSX compiled script: res://scripts/Hero.cs\n')],
      ['.godotcsx/bin/Demo.dll', Buffer.alloc(65536, 3)],
      ['.godotcsx/runtime/bcl-bundle.gz', Buffer.alloc(262144, 5)],
    ]));
    const pckFile = path.join(mgDir, 'subpackage', 'assets', 'godot.pck.bin.txt');
    fs.writeFileSync(pckFile, cleanPck);

    // 1. Positive clean pass
    const okReport = auditMiniGamePackage({ project: projDir, minigameDir: mgDir, platform: 'wechat' });
    assert.equal(okReport.passed, true, `Expected clean audit to pass, errors=${JSON.stringify(okReport.errors)}`);
    assert.ok(okReport.unitStandard.includes('MB'));
    assert.ok(okReport.pckAudit.top10LargestFiles.length >= 3);
    assert.equal(okReport.pckAudit.top10LargestFiles[0].path, '.godotcsx/runtime/bcl-bundle.gz');
    assert.equal(okReport.textureAudit.blackTextureRisk, false);

    // 2. Negative: VRAM Compressed texture with import_etc2_astc=false
    fs.writeFileSync(path.join(projDir, 'project.godot'), 'config_version=5\n[rendering]\ntextures/vram_compression/import_etc2_astc=false\n', 'utf8');
    const blackTexReport = auditMiniGamePackage({ project: projDir, minigameDir: mgDir, platform: 'wechat' });
    assert.equal(blackTexReport.passed, false);
    assert.equal(blackTexReport.textureAudit.blackTextureRisk, true);
    assert.ok(blackTexReport.errors.some(e => e.code === 'VRAM_COMPRESSED_WITHOUT_ETC2_ASTC'));

    // 3. Negative: Leaked .pdb + obj/ + .keystore inside .pck
    fs.writeFileSync(path.join(projDir, 'project.godot'), 'config_version=5\n[rendering]\ntextures/vram_compression/import_etc2_astc=true\n', 'utf8');
    const dirtyPck = packPckV3(new Map([
      ['project.godot', Buffer.from('config_version=5\n')],
      ['debug/Game.pdb', Buffer.alloc(4096, 9)],
      ['obj/Debug/temp.dat', Buffer.alloc(2048, 2)],
      ['release.keystore', Buffer.alloc(512, 4)],
    ]));
    fs.writeFileSync(pckFile, dirtyPck);
    const dirtyReport = auditMiniGamePackage({ project: projDir, minigameDir: mgDir, platform: 'wechat' });
    assert.equal(dirtyReport.passed, false);
    assert.equal(dirtyReport.pckAudit.forbiddenFiles.length, 3);
    assert.ok(dirtyReport.errors.some(e => e.code === 'FORBIDDEN_FILE_IN_PCK' && e.message.includes('.pdb')));

    // 4. Large uncompressed texture VRAM warning check
    fs.writeFileSync(path.join(projDir, 'textures', 'huge.png'), Buffer.alloc(700 * 1024, 1));
    fs.writeFileSync(path.join(projDir, 'textures', 'huge.png.import'), '[remap]\nimporter="texture"\n[params]\ncompress/mode=0\n', 'utf8');
    const texInspect = inspectProjectTextures(projDir, 0.5);
    assert.equal(texInspect.largeUncompressedCount, 1);
    assert.ok(texInspect.largeUncompressedTextures[0].estimatedVramMB > 2.0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('STAGE3-004 GodotCSX Studio editor plugin files exist, use MB/ms units, and contain zero hardcoded local machine paths', () => {
  const requiredEditorFiles = [
    'plugin.cfg',
    'plugin.gd',
    'godotcsx_i18n.gd',
    'godotcsx_studio_panel.gd',
    'godotcsx_export_center.gd',
    'godotcsx_export_plugin.gd',
  ];
  for (const f of requiredEditorFiles) {
    const full = path.join(EDITOR_ADDON_DIR, f);
    assert.ok(fs.existsSync(full), `Missing GodotCSX Studio editor file: ${f}`);
  }

  const pluginGd = fs.readFileSync(path.join(EDITOR_ADDON_DIR, 'plugin.gd'), 'utf8');
  assert.ok(pluginGd.includes('func _build() -> bool'), 'plugin.gd must implement _build() F5 hook');
  assert.ok(pluginGd.includes('GodotCSX Studio'), 'plugin.gd must register GodotCSX Studio bottom panel');
  assert.ok(pluginGd.includes('Vector2i(1060, 700)'), 'Export center must default to 1060x700');

  const exportCenterGd = fs.readFileSync(path.join(EDITOR_ADDON_DIR, 'godotcsx_export_center.gd'), 'utf8');
  assert.ok(exportCenterGd.includes('.godotcsx/export-profiles.json'));
  assert.ok(exportCenterGd.includes('DEFAULT_WINDOW_SIZE: Vector2i = Vector2i(1060, 700)'));

  const exportPluginGd = fs.readFileSync(path.join(EDITOR_ADDON_DIR, 'godotcsx_export_plugin.gd'), 'utf8');
  assert.ok(exportPluginGd.includes('return "GodotCSXUniversalExporter"'));

  // Zero hardcoded machine paths across all Stage3-004 source files
  const filesToScan = [
    NEW_CLI_PATH,
    path.join(REPO_ROOT, 'tools', 'godotcsx-cli', 'web-h5-packager.cjs'),
    path.join(REPO_ROOT, 'tools', 'godotcsx-cli', 'minigame-auditor.cjs'),
    path.join(REPO_ROOT, 'tools', 'godotcsx-cli', 'zip-builder.cjs'),
    ...requiredEditorFiles.map(f => path.join(EDITOR_ADDON_DIR, f)),
  ];
  const forbiddenPathRe = /[A-Za-z]:\\(?:Godot_v|soft\\|Users\\|project\\)/;
  for (const fp of filesToScan) {
    const text = fs.readFileSync(fp, 'utf8');
    assert.ok(!forbiddenPathRe.test(text), `Hardcoded machine path found in ${path.relative(REPO_ROOT, fp)}`);
  }
});
