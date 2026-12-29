'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SAMPLE_3D_DIR = path.join(REPO_ROOT, 'samples', 'squash-the-creeps-3d');
const SAMPLE_2D_DIR = path.join(REPO_ROOT, 'samples', 'commercial-2d-game');

const cli = require(path.join(REPO_ROOT, 'tools', 'godotcsx-cli', 'godotcsx-cli.cjs'));

// Matches forbidden KB unit mentions EXCEPT Android OS proper noun "16 KB" page alignment
const FORBIDDEN_KB_RE = /(?<!\d)(?!16\s*KB\b)\d+(?:\.\d+)?\s*KB\b/i;
const REAL_WX_APPID_RE = /\bwx[0-9a-f]{16}\b/i;
const MACHINE_PATH_RE = /[A-Z]:\\(?:project|Users|Godot_v|soft)\\/i;

test('STAGE3-005: Squash the Creeps 3D sample has clean zero-.gd zero-MonoWasmHost 3D+2D structure', () => {
  const requiredFiles = [
    'project.godot',
    'SquashTheCreeps3D.csproj',
    'Main.tscn',
    'Player.tscn',
    'Mob.tscn',
    'export_presets.cfg',
    'godotcsx.minigame.json',
    '.gitignore',
    'README.md',
    'data/game-rules.json',
    '.vscode/launch.json',
    '.vscode/tasks.json',
    'addons/godotcsx_runtime/godotcsx_runtime.gdextension',
    'addons/godotcsx_editor/plugin.cfg',
    'addons/godotcsx_editor/plugin.gd',
    'scripts/Main.cs',
    'scripts/Player.cs',
    'scripts/Mob.cs',
    'scripts/ScoreLabel.cs',
    'scripts/HotUpdateBanner.cs',
    'scripts/TouchControls.cs',
  ];
  for (const rel of requiredFiles) {
    assert.equal(fs.existsSync(path.join(SAMPLE_3D_DIR, rel)), true, `Missing sample file: ${rel}`);
  }

  // Zero .gd business glue scripts outside addons/godotcsx_editor
  const scriptsDir = path.join(SAMPLE_3D_DIR, 'scripts');
  const scriptFiles = fs.readdirSync(scriptsDir);
  assert.equal(scriptFiles.some(f => f.endsWith('.gd')), false, 'scripts/ must contain zero .gd files');

  // Zero MonoWasmHost in all 3 .tscn scenes
  for (const scene of ['Main.tscn', 'Player.tscn', 'Mob.tscn']) {
    const content = fs.readFileSync(path.join(SAMPLE_3D_DIR, scene), 'utf8');
    assert.equal(content.includes('MonoWasmHost'), false, `${scene} must not contain MonoWasmHost`);
  }

  // project.godot checks: Main.tscn + ETC2/ASTC + GodotCSX Studio plugin
  const pg = fs.readFileSync(path.join(SAMPLE_3D_DIR, 'project.godot'), 'utf8');
  assert.match(pg, /run\/main_scene="res:\/\/Main\.tscn"/);
  assert.match(pg, /textures\/vram_compression\/import_etc2_astc=true/);
  assert.match(pg, /addons\/godotcsx_editor\/plugin\.cfg/);

  // Historical 2D sample remains completely intact
  assert.equal(fs.existsSync(path.join(SAMPLE_2D_DIR, 'project.godot')), true);
  assert.equal(fs.existsSync(path.join(SAMPLE_2D_DIR, 'StarfallVanguard.csproj')), true);
});

test('STAGE3-005: Squash the Creeps 3D scripts showcase unrestricted C# 13, 3D physics, touch controls, HMR & HotUpdate', () => {
  const playerCs = fs.readFileSync(path.join(SAMPLE_3D_DIR, 'scripts', 'Player.cs'), 'utf8');
  assert.match(playerCs, /class Player : CharacterBody3D/);
  assert.match(playerCs, /\[ExportRange\(/);
  assert.match(playerCs, /\[Signal\]/);
  assert.match(playerCs, /\[GodotNode\("Pivot"\)\]/);
  assert.match(playerCs, /\[PersistState\]/);
  assert.match(playerCs, /MoveAndSlide\(\)/);
  assert.match(playerCs, /GetSlideCollisionCount\(\)/);

  const mobCs = fs.readFileSync(path.join(SAMPLE_3D_DIR, 'scripts', 'Mob.cs'), 'utf8');
  assert.match(mobCs, /class Mob : CharacterBody3D/);
  assert.match(mobCs, /LookAtFromPosition\(/);
  assert.match(mobCs, /\[Signal\]/);
  assert.match(mobCs, /QueueFree\(\)/);

  const mainCs = fs.readFileSync(path.join(SAMPLE_3D_DIR, 'scripts', 'Main.cs'), 'utf8');
  assert.match(mainCs, /using System\.Linq;/);
  assert.match(mainCs, /using System\.Text\.Json;/);
  assert.match(mainCs, /await ToSignal\(/);
  assert.match(mainCs, /try\s*\{[\s\S]*catch[\s\S]*finally/);
  assert.match(mainCs, /using FileStream/);
  assert.match(mainCs, /StressMobBurst/);
  assert.match(mainCs, /auto-play-rounds/);
  assert.match(mainCs, /squash3d_save\.json/);
  assert.match(mainCs, /HotUpdate\.MarkBootHealthy\(\)/);

  const touchCs = fs.readFileSync(path.join(SAMPLE_3D_DIR, 'scripts', 'TouchControls.cs'), 'utf8');
  assert.match(touchCs, /StyleBoxFlat/);
  assert.match(touchCs, /InputEventScreenTouch/);
  assert.match(touchCs, /InputEventScreenDrag/);

  const bannerCs = fs.readFileSync(path.join(SAMPLE_3D_DIR, 'scripts', 'HotUpdateBanner.cs'), 'utf8');
  assert.match(bannerCs, /HotUpdate\.GetState\(\)/);
});

test('STAGE3-005: Squash the Creeps 3D scenes parse cleanly through godotcsx-cli parseTscnNodes & zero privacy/machine path leaks', () => {
  const mainTscn = fs.readFileSync(path.join(SAMPLE_3D_DIR, 'Main.tscn'), 'utf8');
  const nodes = cli.parseTscnNodes(mainTscn);
  const paths = new Set(nodes.map(n => n.relPath));
  assert.equal(paths.has('Player'), true);
  assert.equal(paths.has('Ground'), true);
  assert.equal(paths.has('SpawnPath/SpawnLocation'), true);
  assert.equal(paths.has('MobTimer'), true);
  assert.equal(paths.has('UserInterface/HudRoot/ScoreLabel'), true);
  assert.equal(paths.has('UserInterface/HudRoot/HotUpdateBanner'), true);
  assert.equal(paths.has('UserInterface/HudRoot/TouchControls'), true);

  // Zero real WeChat AppIDs or local machine paths in sample config files
  for (const rel of ['godotcsx.minigame.json', '.vscode/launch.json', '.vscode/tasks.json', 'project.godot', 'README.md']) {
    const txt = fs.readFileSync(path.join(SAMPLE_3D_DIR, rel), 'utf8');
    assert.equal(REAL_WX_APPID_RE.test(txt), false, `Real WeChat AppID leaked in ${rel}`);
    assert.equal(MACHINE_PATH_RE.test(txt), false, `Hardcoded machine path leaked in ${rel}`);
  }
});

test('STAGE3-005: verify-commercial-v1.ps1 defines all 6 acceptance gates and preserves console codepage', () => {
  const scriptPath = path.join(REPO_ROOT, 'tools', 'verify-commercial-v1.ps1');
  assert.equal(fs.existsSync(scriptPath), true);
  const txt = fs.readFileSync(scriptPath, 'utf8');
  assert.match(txt, /GATE 1:/i);
  assert.match(txt, /GATE 2:/i);
  assert.match(txt, /GATE 3:/i);
  assert.match(txt, /GATE 4:/i);
  assert.match(txt, /GATE 5:/i);
  assert.match(txt, /GATE 6:/i);
  assert.match(txt, /Restore-ConsoleCodePage/);
  assert.match(txt, /samples\\squash-the-creeps-3d/);
  assert.equal(REAL_WX_APPID_RE.test(txt), false, 'verify-commercial-v1.ps1 must not embed any real AppID');
});

test('STAGE3-005: Commercial documentation suite uses 100% MB/ms units with zero KB file-size violations or leaks', () => {
  const docsToCheck = [
    path.join(REPO_ROOT, 'README.md'),
    path.join(REPO_ROOT, 'docs', 'commercial-developer-guide.md'),
    path.join(REPO_ROOT, 'docs', 'cli-and-studio-reference.md'),
    path.join(SAMPLE_3D_DIR, 'README.md'),
  ];

  for (const docPath of docsToCheck) {
    assert.equal(fs.existsSync(docPath), true, `Missing commercial doc: ${path.relative(REPO_ROOT, docPath)}`);
    const content = fs.readFileSync(docPath, 'utf8');
    const rel = path.relative(REPO_ROOT, docPath);
    assert.equal(FORBIDDEN_KB_RE.test(content), false, `Forbidden KB unit found in ${rel}`);
    assert.equal(REAL_WX_APPID_RE.test(content), false, `Real WeChat AppID leaked in ${rel}`);
    assert.equal(MACHINE_PATH_RE.test(content), false, `Hardcoded machine path leaked in ${rel}`);
  }

  const rootReadme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  assert.match(rootReadme, /GodotCSX Commercial v1\.0/);
  assert.match(rootReadme, /Squash the Creeps 3D/);
  assert.match(rootReadme, /944/);
  assert.match(rootReadme, /Godot\.HotUpdate|HotUpdate/);
  assert.match(rootReadme, /GodotCSX Studio/);
  assert.match(rootReadme, /docs\/commercial-developer-guide\.md/);
  assert.match(rootReadme, /docs\/cli-and-studio-reference\.md/);

  const devGuide = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'commercial-developer-guide.md'), 'utf8');
  assert.match(devGuide, /\[PersistState\]/);
  assert.match(devGuide, /ToSignal/);
  assert.match(devGuide, /HotUpdate/);
  assert.match(devGuide, /--watch/);

  const cliRef = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'cli-and-studio-reference.md'), 'utf8');
  for (const cmd of cli.STAGE3_SUBCOMMANDS) {
    assert.equal(cliRef.includes(cmd), true, `docs/cli-and-studio-reference.md must document CLI subcommand '${cmd}'`);
  }
  assert.match(cliRef, /1060\s*[×x]\s*700/);
  assert.match(cliRef, /audit-minigame/);
});

test('STAGE3-005: godotcsx-cli codegen works cleanly on an isolated copy of Squash the Creeps 3D', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-s305-cg-'));
  try {
    fs.copyFileSync(path.join(SAMPLE_3D_DIR, 'Main.tscn'), path.join(tmpDir, 'Main.tscn'));
    fs.copyFileSync(path.join(SAMPLE_3D_DIR, 'Player.tscn'), path.join(tmpDir, 'Player.tscn'));
    fs.copyFileSync(path.join(SAMPLE_3D_DIR, 'Mob.tscn'), path.join(tmpDir, 'Mob.tscn'));
    fs.copyFileSync(path.join(SAMPLE_3D_DIR, 'SquashTheCreeps3D.csproj'), path.join(tmpDir, 'SquashTheCreeps3D.csproj'));
    const res = cli.cmdCodegen({ project: tmpDir, skipBuild: true });
    assert.equal(res.sceneCount, 3);
    const genText = fs.readFileSync(res.generatedFile, 'utf8');
    assert.match(genText, /namespace SquashTheCreeps3D\.Generated;/);
    assert.match(genText, /public static class Main/);
    assert.match(genText, /public static class Player/);
    assert.match(genText, /public static class Mob/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
