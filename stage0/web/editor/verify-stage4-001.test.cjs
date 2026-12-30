'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const cli = require(path.join(REPO_ROOT, 'tools', 'godotcsx-cli', 'godotcsx-cli.cjs'));
const packager = require(path.join(REPO_ROOT, 'tools', 'package-release', 'package-godotcsx-release.cjs'));

const FORBIDDEN_KB_RE = /(?<!\d)(?!16\s*KB\b)\d+(?:\.\d+)?\s*KB\b/i;
const REAL_WX_APPID_RE = /\bwx[0-9a-f]{16}\b/i;

test('STAGE4-001: CLI preserves STAGE3_SUBCOMMANDS (14) and exposes STAGE4_SUBCOMMANDS (pack-release), ALL_SUBCOMMANDS, package:release, and .gitignore rules', () => {
  assert.equal(cli.STAGE3_SUBCOMMANDS.length, 14);
  assert.ok(cli.STAGE4_SUBCOMMANDS.includes('pack-release'));
  assert.ok(cli.ALL_SUBCOMMANDS.length >= 15);
  assert.equal(cli.ALL_SUBCOMMANDS.length, cli.STAGE3_SUBCOMMANDS.length + cli.STAGE4_SUBCOMMANDS.length);
  assert.ok(cli.MANAGED_EXCLUDE_RULES.includes('libs/godotcsx/*'));
  assert.ok(cli.MANAGED_EXCLUDE_RULES.includes('libs/godotcsx/**'));
  assert.ok(cli.MANAGED_EXCLUDE_RULES.includes('NuGet.Config'));
  assert.ok(cli.MANAGED_EXCLUDE_RULES.includes('*.nupkg'));

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['package:release'], 'node tools/package-release/package-godotcsx-release.cjs');

  const gi = fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8');
  assert.match(gi, /\*\.nupkg/);
  assert.match(gi, /\*\.tar\.gz/);
  assert.match(gi, /libs\/godotcsx\//);

  const csproj = fs.readFileSync(path.join(REPO_ROOT, 'sdk', 'GodotCSX.Runtime', 'FullEngine', 'GodotCSX.FullRuntime.csproj'), 'utf8');
  assert.match(csproj, /<PackageId>GodotCSX\.Runtime<\/PackageId>/);
  assert.match(csproj, /<GenerateDocumentationFile>true<\/GenerateDocumentationFile>/);
  assert.match(csproj, /CS1591/);
});

test('STAGE4-001: Standalone mode generates offline NuGet.Config (<clear /> + ./libs/godotcsx/nuget) and PackageReference .csproj without source-repo paths', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-s401-sa-'));
  try {
    const projDir = path.join(tmp, 'Spaced Standalone App');
    const manifestDir = path.join(projDir, 'libs', 'godotcsx', 'prebuilt');
    fs.mkdirSync(manifestDir, { recursive: true });
    fs.writeFileSync(path.join(manifestDir, 'toolchain-manifest.json'), JSON.stringify({
      schemaVersion: 1,
      mode: 'standalone',
      version: '1.1.0',
      releaseTag: 'v1.1.0',
      nugetPackageVersion: '1.1.0',
    }), 'utf8');

    const mode = cli.detectToolchainMode(projDir);
    assert.equal(mode.standalone, true);

    const offlineCfg = cli.writeStandaloneNugetConfig(projDir, { allowOnlineNuget: false });
    const offlineXml = fs.readFileSync(offlineCfg, 'utf8');
    assert.match(offlineXml, /<clear\s*\/>/);
    assert.match(offlineXml, /value="\.\/libs\/godotcsx\/nuget"/);
    assert.equal(offlineXml.includes('nuget.org'), false);

    const onlineCfg = cli.writeStandaloneNugetConfig(projDir, { allowOnlineNuget: true });
    assert.ok(fs.readFileSync(onlineCfg, 'utf8').includes('api.nuget.org'));

    const vscode = cli.buildVscodeConfigs(projDir);
    assert.ok(vscode.tasksJson.tasks[0].args.includes('${workspaceFolder}/libs/godotcsx/tools/godotcsx-cli/godotcsx-cli.cjs'));
    assert.equal(JSON.stringify(vscode).includes(REPO_ROOT), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('STAGE4-001: SHA256SUMS verification passes valid archives and strictly blocks missing manifest, tampered byte, and missing entry without mutating project', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-s401-sha-'));
  try {
    const cacheDir = path.join(tmp, 'cache');
    const projDir = path.join(tmp, 'Target Project');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(projDir, { recursive: true });

    const payload = Buffer.from('godotcsx-stage4-archive-payload-v1.1.0', 'utf8');
    const archiveName = 'godotcsx-runtime-windows-x86_64.tar.gz';
    const archivePath = path.join(cacheDir, archiveName);
    fs.writeFileSync(archivePath, payload);
    const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');

    // Negative 1: Missing SHA256SUMS.txt
    assert.throws(
      () => cli.verifyCacheArchives(cacheDir, [archiveName]),
      /Missing SHA256SUMS\.txt/i
    );

    // Positive: Valid SHA256SUMS.txt
    fs.writeFileSync(path.join(cacheDir, 'SHA256SUMS.txt'), `${expectedSha}  ${archiveName}\n`, 'utf8');
    const verified = cli.verifyCacheArchives(cacheDir, [archiveName]);
    assert.equal(verified.length, 1);
    assert.equal(verified[0].sha256, expectedSha);

    // Negative 2: Missing manifest entry
    assert.throws(
      () => cli.verifyCacheArchives(cacheDir, ['godotcsx-runtime-android.tar.gz']),
      /missing required archive entry/i
    );

    // Negative 3: 1-byte tampered archive rejected by cmdInstallRuntime with zero project mutation
    const tampered = Buffer.from(payload);
    tampered[0] ^= 0xff;
    fs.writeFileSync(archivePath, tampered);
    assert.throws(
      () => cli.cmdInstallRuntime({ project: projDir, version: 'v1.1.0', cacheDir, platforms: 'windows' }),
      /SHA-256 verification failed/i
    );
    assert.equal(fs.existsSync(path.join(projDir, 'addons')), false, 'Tampered cache must not mutate project directory');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('STAGE4-001: GodotCSX Studio Installer wizard, i18n, ExportPlugin bloat skip rules, and sample addon sync are complete', () => {
  const sdkAddon = path.join(REPO_ROOT, 'sdk', 'addons', 'godotcsx_editor');
  const sampleAddon = path.join(REPO_ROOT, 'samples', 'squash-the-creeps-3d', 'addons', 'godotcsx_editor');

  const wizardGd = fs.readFileSync(path.join(sdkAddon, 'godotcsx_installer_wizard.gd'), 'utf8');
  assert.match(wizardGd, /Vector2i\(760,\s*540\)/);
  assert.match(wizardGd, /FileAccess\.get_sha256/);
  assert.match(wizardGd, /SHA256SUMS\.txt/);
  assert.match(wizardGd, /func install_from_cache/);
  assert.match(wizardGd, /OS\.execute\("tar"/);

  const pluginGd = fs.readFileSync(path.join(sdkAddon, 'plugin.gd'), 'utf8');
  assert.match(pluginGd, /libs\/godotcsx\/tools\/godotcsx-cli\/godotcsx-cli\.cjs/);
  assert.match(pluginGd, /func open_installer_window/);
  assert.match(pluginGd, /func close_installer_window/);

  const i18nGd = fs.readFileSync(path.join(sdkAddon, 'godotcsx_i18n.gd'), 'utf8');
  assert.match(i18nGd, /godotcsx\/editor\/language/);

  const expGd = fs.readFileSync(path.join(sdkAddon, 'godotcsx_export_plugin.gd'), 'utf8');
  assert.match(expGd, /res:\/\/libs\/godotcsx\//);
  assert.match(expGd, /\.nupkg/);
  assert.match(expGd, /res:\/\/nuget\.config/);

  // Verify sample addon matches sdk addon byte-for-byte (no drift)
  for (const f of ['plugin.gd', 'godotcsx_i18n.gd', 'godotcsx_export_plugin.gd', 'godotcsx_studio_panel.gd', 'godotcsx_installer_wizard.gd']) {
    const a = fs.readFileSync(path.join(sdkAddon, f), 'utf8');
    const b = fs.readFileSync(path.join(sampleAddon, f), 'utf8');
    assert.equal(a, b, `Sample addon file out of sync with SDK: ${f}`);
  }
});

test('STAGE4-001: Installer manifest builder & release packager obey MB/ms units and zero privacy leaks', () => {
  const manifest = packager.buildInstallerManifest('1.1.0', 'v1.1.0', 'GodotCSX.Runtime.1.1.0.nupkg');
  assert.equal(manifest.version, '1.1.0');
  assert.equal(manifest.releaseTag, 'v1.1.0');
  assert.equal(manifest.archives.addonZip, 'godotcsx-addon.zip');
  assert.equal(manifest.archives.assetLibZip, 'godotcsx-assetlib.zip');
  assert.equal(manifest.archives.toolchainTarGz, 'godotcsx-toolchain.tar.gz');
  assert.equal(manifest.archives.allPlatformsRuntimeTarGz, 'godotcsx-runtime-all-platforms.tar.gz');

  const packagerSrc = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'package-release', 'package-godotcsx-release.cjs'), 'utf8');
  assert.equal(FORBIDDEN_KB_RE.test(packagerSrc), false, 'Release packager must not use KB file size units');
  assert.equal(REAL_WX_APPID_RE.test(packagerSrc), false, 'Release packager must not contain real AppID');
});
