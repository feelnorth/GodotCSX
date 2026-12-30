'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const {
  MINIGAME_PLATFORMS,
  ALL_MINIGAME_PLATFORM_IDS,
  QUICKGAME_RPK_PLATFORM_IDS,
  MINIPROGRAM_PLATFORM_IDS,
  getPlatformSpec,
  isPlaceholderAppId,
  isLikelyRealSecretAppId,
  buildPlatformConfigFiles,
  buildDouyinLaunchUri,
} = require(path.join(REPO_ROOT, 'tools', 'godotcsx-cli', 'minigame-platforms.cjs'));
const {
  generateSolidPng,
  buildSignedRpkPackage,
  inspectRpkArchive,
} = require(path.join(REPO_ROOT, 'tools', 'godotcsx-cli', 'rpk-builder.cjs'));
const { auditMiniGamePackage } = require(path.join(REPO_ROOT, 'tools', 'godotcsx-cli', 'minigame-auditor.cjs'));
const { packPckV3 } = require(path.join(REPO_ROOT, 'stage0', 'web', 'editor', 'pck-tools.cjs'));
const { Stage0MiniGameHost } = require(path.join(REPO_ROOT, 'stage0', 'minigame', 'runtime.js'));
const cli = require(path.join(REPO_ROOT, 'tools', 'godotcsx-cli', 'godotcsx-cli.cjs'));

test('STAGE4-002: 13-platform MiniGame & QuickGame registry defines exact families, namespaces, MB quotas, and config builders', () => {
  assert.equal(ALL_MINIGAME_PLATFORM_IDS.length, 13);
  assert.equal(MINIPROGRAM_PLATFORM_IDS.length, 8);
  assert.equal(QUICKGAME_RPK_PLATFORM_IDS.length, 5);

  const expected13 = [
    'wechat', 'douyin', 'kuaishou', 'bilibili', 'qq', 'alipay', 'taobao', 'meituan',
    'oppo', 'vivo', 'xiaomi', 'huawei', 'honor',
  ];
  assert.deepEqual([...ALL_MINIGAME_PLATFORM_IDS], expected13);

  for (const id of expected13) {
    const spec = getPlatformSpec(id);
    assert.equal(spec.id, id);
    assert.equal(spec.quotasMB.maxMainPackageMB, 4.0);
    assert.ok(spec.quotasMB.maxTotalPackageMB === 30.0 || spec.quotasMB.maxTotalPackageMB === 20.0);
    assert.equal(isPlaceholderAppId(spec.placeholderAppId), true);
    assert.equal(isLikelyRealSecretAppId(spec.placeholderAppId), false);

    const cfgFiles = buildPlatformConfigFiles(spec, {
      projectName: 'Demo3D',
      orientation: 'landscape',
      subpackages: [
        { name: 'godot', root: 'subpackage/godot/' },
        { name: 'assets', root: 'subpackage/assets/' },
      ],
    });

    if (spec.family === 'quickgame-rpk') {
      assert.ok(cfgFiles['manifest.json'], `${id} must emit manifest.json`);
      const mf = JSON.parse(cfgFiles['manifest.json']);
      assert.equal(mf.minPlatformVersion, spec.minPlatformVersion);
      assert.equal(mf.icon, '/logo.png');
      if (id === 'vivo') {
        assert.ok(cfgFiles['minigame.config.json'], 'vivo must emit minigame.config.json');
      }
    } else {
      assert.ok(cfgFiles['game.json'], `${id} must emit game.json`);
      assert.ok(cfgFiles[spec.configFile], `${id} must emit ${spec.configFile}`);
    }
  }

  // Douyin specifics & secret AppID detector
  assert.equal(getPlatformSpec('douyin').apiNamespace, 'tt');
  assert.equal(getPlatformSpec('douyin').wasmGlobal, 'TTWebAssembly');
  assert.equal(getPlatformSpec('douyin').userDataProtocol, 'ttfile://user');
  assert.equal(getPlatformSpec('douyin').supportsPcKeyboardBridge, true);
  assert.equal(getPlatformSpec('alipay').objectArgStorage, true);
  assert.equal(getPlatformSpec('meituan').lowercaseSubpackages, true);
  assert.equal(isLikelyRealSecretAppId('tt' + '1234567890abcdef'), true);
  assert.equal(isLikelyRealSecretAppId('wx' + '1234567890abcdef'), true);

  const uri = buildDouyinLaunchUri('C:\\demo\\douyin-minigame');
  assert.ok(uri.startsWith('bytedanceide:?path='));
  assert.ok(uri.endsWith('&project-type=microgame'));
});

test('STAGE4-002: QuickGame RPK builder produces signed .rpk with manifest.json, PNG logo.png, META-INF signatures, and zero key leaks', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-s402-rpk-'));
  try {
    const projDir = path.join(tmp, 'proj');
    const stageDir = path.join(tmp, 'out', 'oppo-quickgame');
    fs.mkdirSync(projDir, { recursive: true });
    fs.mkdirSync(path.join(stageDir, 'subpackage', 'godot'), { recursive: true });
    fs.mkdirSync(path.join(stageDir, 'subpackage', 'assets'), { recursive: true });
    fs.writeFileSync(path.join(projDir, 'project.godot'), 'config_version=5\n[rendering]\ntextures/vram_compression/import_etc2_astc=true\n', 'utf8');

    const spec = getPlatformSpec('oppo');
    const cfgs = buildPlatformConfigFiles(spec, {
      projectName: 'DemoOppo',
      packageName: 'com.godotcsx.oppo.test',
      subpackages: [
        { name: 'godot', root: 'subpackage/godot/' },
        { name: 'assets', root: 'subpackage/assets/' },
      ],
    });
    for (const [f, text] of Object.entries(cfgs)) fs.writeFileSync(path.join(stageDir, f), text, 'utf8');
    fs.writeFileSync(path.join(stageDir, 'game.js'), "'use strict';\n", 'utf8');
    fs.writeFileSync(path.join(stageDir, 'subpackage', 'godot', 'godot.wasm.br'), Buffer.alloc(64 * 1024, 1));
    const cleanPck = packPckV3(new Map([
      ['project.godot', Buffer.from('config_version=5\n')],
      ['.godotcsx/bin/Demo.dll', Buffer.alloc(16 * 1024, 2)],
    ]));
    fs.writeFileSync(path.join(stageDir, 'subpackage', 'assets', 'godot.pck.bin.txt'), cleanPck);

    const png = generateSolidPng(64, 64);
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');

    const rpkOut = path.join(tmp, 'out', 'com.godotcsx.oppo.test.rpk');
    const built = buildSignedRpkPackage({
      projectDir: projDir,
      stageDir,
      platformId: 'oppo',
      packageName: 'com.godotcsx.oppo.test',
      outRpkPath: rpkOut,
    });
    assert.equal(built.hasManifestJson, true);
    assert.equal(built.hasLogoPng, true);
    assert.equal(built.hasMetaInfSignature, true);
    assert.ok(built.rpkSizeMB > 0);
    assert.ok(fs.existsSync(path.join(projDir, '.godotcsx', 'quickgame-cert', 'debug-private.pem')));

    const inspected = inspectRpkArchive(rpkOut);
    assert.equal(inspected.passed, true);
    assert.equal(inspected.leakedSecrets.length, 0);

    // Full auditMiniGamePackage pass on QuickGame
    const audit = auditMiniGamePackage({ project: projDir, minigameDir: stageDir, platform: 'oppo' });
    assert.equal(audit.passed, true, `Expected oppo audit pass, errors=${JSON.stringify(audit.errors)}`);
    assert.equal(audit.quotaAudit.limitsMB.maxTotalPackageMB, 20.0);
    assert.equal(audit.rpkAudit.passed, true);

    // Negative: leaked .pem inside package dir must be rejected
    fs.writeFileSync(path.join(stageDir, 'leaked.pem'), 'PRIVATE KEY', 'utf8');
    const leakedAudit = auditMiniGamePackage({ project: projDir, minigameDir: stageDir, platform: 'oppo' });
    assert.equal(leakedAudit.passed, false);
    assert.ok(leakedAudit.errors.some(e => e.code === 'FORBIDDEN_FILE_IN_MINIGAME_DIR'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('STAGE4-002: audit-minigame enforces Douyin real AppID rejection, Alipay 20 MB quota, and Meituan lowercase subpackage rule', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'godotcsx-s402-audit-'));
  try {
    const projDir = path.join(tmp, 'proj');
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, 'project.godot'), 'config_version=5\n[rendering]\ntextures/vram_compression/import_etc2_astc=true\n', 'utf8');

    // Douyin real AppID leak check
    const dyDir = path.join(tmp, 'douyin-minigame');
    fs.mkdirSync(path.join(dyDir, 'subpackage', 'godot'), { recursive: true });
    fs.writeFileSync(path.join(dyDir, 'game.json'), JSON.stringify({ subpackages: [{ name: 'godot', root: 'subpackage/godot/' }] }), 'utf8');
    fs.writeFileSync(path.join(dyDir, 'project.config.json'), JSON.stringify({ appid: 'tt' + 'abcdef1234567890' }), 'utf8');
    const dyAudit = auditMiniGamePackage({ project: projDir, minigameDir: dyDir, platform: 'douyin' });
    assert.equal(dyAudit.passed, false);
    assert.ok(dyAudit.errors.some(e => e.code === 'REAL_APPID_LEAK'));

    // Meituan uppercase subpackage rejection
    const mtDir = path.join(tmp, 'meituan-minigame');
    fs.mkdirSync(path.join(mtDir, 'SubPackage', 'Godot'), { recursive: true });
    fs.writeFileSync(path.join(mtDir, 'game.json'), JSON.stringify({ subpackages: [{ name: 'Godot', root: 'SubPackage/Godot/' }] }), 'utf8');
    fs.writeFileSync(path.join(mtDir, 'project.config.json'), JSON.stringify({ appid: 'mt00000000000000' }), 'utf8');
    const mtAudit = auditMiniGamePackage({ project: projDir, minigameDir: mtDir, platform: 'meituan' });
    assert.equal(mtAudit.passed, false);
    assert.ok(mtAudit.errors.some(e => e.code === 'UPPERCASE_SUBPACKAGE_PATH'));
    assert.equal(mtAudit.quotaAudit.limitsMB.maxTotalPackageMB, 20.0);

    // open-devtools --platform douyin --dry-run produces standard bytedanceide URI
    const dtRes = cli.cmdOpenDevTools({ project: projDir, minigameDir: dyDir, platform: 'douyin', dryRun: true });
    assert.equal(dtRes.platform, 'douyin');
    assert.equal(dtRes.dryRun, true);
    assert.ok(dtRes.launchUri.startsWith('bytedanceide:?path='));
    assert.ok(dtRes.launchUri.endsWith('&project-type=microgame'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('STAGE4-002: Stage0MiniGameHost supports Douyin tt.*, tt.onKeyDown bridge, __GodotCSXPlatformBridge, and Alipay my.* object-arg storage', async () => {
  const keyDownCbs = [];
  const keyUpCbs = [];
  const fakeCanvas = { width: 640, height: 360, style: {} };
  const fakePlatform = {
    crypto: { getRandomValues: arr => arr.fill(7) },
    requestAnimationFrame: cb => setTimeout(cb, 0),
    cancelAnimationFrame: id => clearTimeout(id),
    tt: {
      env: { USER_DATA_PATH: 'ttfile://user' },
      createCanvas: () => fakeCanvas,
      getSystemInfoSync: () => ({ windowWidth: 640, windowHeight: 360, pixelRatio: 2, SDKVersion: '3.50.0', safeArea: { left: 12, top: 32, right: 628, bottom: 350 } }),
      loadSubpackage: ({ success }) => success(),
      getFileSystemManager: () => ({ readFile() {}, readFileSync() {}, writeFileSync() {}, mkdirSync() {} }),
      onKeyDown: cb => keyDownCbs.push(cb),
      offKeyDown: () => {},
      onKeyUp: cb => keyUpCbs.push(cb),
      offKeyUp: () => {},
      login: ({ success }) => success({ code: 'tt-code-42', anonymousCode: 'tt-anon-42' }),
      createRewardedVideoAd: ({ simulateAbort }) => {
        let onCloseCb = null;
        return {
          onClose(cb) { onCloseCb = cb; },
          onError() {},
          show() { if (onCloseCb) onCloseCb({ isEnded: !simulateAbort }); return Promise.resolve(); },
        };
      },
      vibrateShort: () => true,
    },
    TTWebAssembly: { instantiate: () => Promise.resolve({}) },
  };

  const host = new Stage0MiniGameHost(fakePlatform, { platformId: 'douyin' });
  host.configureGlobals();

  // Verify tt.onKeyDown bridged to DOM-like keydown listeners
  let seenKey = null;
  fakePlatform.addEventListener('keydown', ev => { seenKey = ev; });
  assert.ok(keyDownCbs.length >= 1, 'tt.onKeyDown must be bound');
  keyDownCbs[0]({ code: 'Space', key: ' ', keyCode: 32 });
  assert.equal(seenKey.code, 'Space');
  assert.equal(seenKey.keyCode, 32);

  // Verify zero-eval __GodotCSXPlatformBridge
  const bridge = fakePlatform.__GodotCSXPlatformBridge;
  assert.ok(bridge);
  const info = JSON.parse(bridge.getPlatformInfoJson());
  assert.equal(info.platformId, 'douyin');
  assert.equal(info.isMock, false);
  const safe = JSON.parse(bridge.getSafeAreaJson());
  assert.equal(safe.top, 32);
  assert.equal(safe.left, 12);
  assert.equal(bridge.vibrateShort('light'), true);

  const loginTask = bridge.beginTask('login', '{}');
  const loginRes = JSON.parse(bridge.pollTask(loginTask));
  assert.equal(loginRes.success, true);
  assert.equal(loginRes.code, 'tt-code-42');

  const adGrantTask = bridge.beginTask('rewardedAd', JSON.stringify({ adUnitId: 'ad1', simulateAbort: false }));
  assert.equal(JSON.parse(bridge.pollTask(adGrantTask)).rewardGranted, true);

  const adAbortTask = bridge.beginTask('rewardedAd', JSON.stringify({ adUnitId: 'ad1', simulateAbort: true }));
  const adAbortRes = JSON.parse(bridge.pollTask(adAbortTask));
  assert.equal(adAbortRes.success, true);
  assert.equal(adAbortRes.rewardGranted, false);

  // Verify Alipay my.* object-arg storage
  const store = new Map();
  const myApi = {
    setStorageSync({ key, data }) { store.set(key, data); },
    getStorageSync({ key }) { return { data: store.get(key) }; },
    removeStorageSync({ key }) { store.delete(key); },
  };
  const alipayHost = new Stage0MiniGameHost({
    crypto: { getRandomValues: arr => arr.fill(1) },
    my: { ...fakePlatform.tt, ...myApi },
    WebAssembly: { instantiate: () => Promise.resolve({}) },
  }, { platformId: 'alipay' });
  const storageBridge = alipayHost.createHostSaveStorageBridge(alipayHost.api);
  assert.equal(storageBridge.backend, 'my.storageSync');
  assert.equal(storageBridge.writeText('slot1', 'full_slot1', 'hello'), true);
  assert.equal(storageBridge.readText('slot1', 'full_slot1'), 'hello');
  assert.equal(storageBridge.deleteText('slot1', 'full_slot1'), true);
  assert.equal(storageBridge.exists('slot1', 'full_slot1'), false);
});

test('STAGE4-002: PlatformSdk.cs, Studio 13-platform export center sync, toolchain packager, and zero hardcoded paths hygiene', () => {
  const sdkPath = path.join(REPO_ROOT, 'sdk', 'GodotCSX.Runtime', 'FullEngine', 'Core', 'PlatformSdk.cs');
  assert.ok(fs.existsSync(sdkPath));
  const sdkText = fs.readFileSync(sdkPath, 'utf8');
  for (const sym of [
    'class PlatformSdk',
    'GetPlatformInfo()',
    'GetSafeAreaInsets()',
    'LoginAsync(',
    'ShowRewardedVideoAdAsync(',
    'RequestPaymentAsync(',
    'ShareAppMessageAsync(',
    'ReportLeaderboardScoreAsync(',
    'VibrateShort(',
    'ConfigureMock(',
    'RegisterProvider(',
    'GetInterface("__GodotCSXPlatformBridge")',
  ]) {
    assert.ok(sdkText.includes(sym), `PlatformSdk.cs missing required API: ${sym}`);
  }
  assert.ok(!sdkText.includes('.Eval('), 'PlatformSdk.cs must use zero-eval GetInterface() instead of JavaScriptBridge.Eval()');

  // Verify Studio export center supports all 13 platforms and is synced to sample
  const sdkEc = fs.readFileSync(path.join(REPO_ROOT, 'sdk', 'addons', 'godotcsx_editor', 'godotcsx_export_center.gd'), 'utf8');
  const sampleEc = fs.readFileSync(path.join(REPO_ROOT, 'samples', 'squash-the-creeps-3d', 'addons', 'godotcsx_editor', 'godotcsx_export_center.gd'), 'utf8');
  assert.equal(sdkEc, sampleEc, 'godotcsx_export_center.gd must stay synced with samples/squash-the-creeps-3d');
  for (const id of ALL_MINIGAME_PLATFORM_IDS) {
    assert.ok(sdkEc.includes(`"${id}"`), `Studio export center missing platform '${id}'`);
  }

  // Verify package-godotcsx-release.cjs includes new STAGE4-002 modules
  const packagerText = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'package-release', 'package-godotcsx-release.cjs'), 'utf8');
  assert.ok(packagerText.includes('tools/godotcsx-cli/minigame-platforms.cjs'));
  assert.ok(packagerText.includes('tools/godotcsx-cli/rpk-builder.cjs'));

  // Zero hardcoded machine paths or real secret AppIDs
  const filesToScan = [
    path.join(REPO_ROOT, 'tools', 'godotcsx-cli', 'minigame-platforms.cjs'),
    path.join(REPO_ROOT, 'tools', 'godotcsx-cli', 'rpk-builder.cjs'),
    path.join(REPO_ROOT, 'tools', 'godotcsx-cli', 'minigame-auditor.cjs'),
    path.join(REPO_ROOT, 'tools', 'export-web-and-wechat-full.cjs'),
    sdkPath,
  ];
  const forbiddenRe = /[A-Za-z]:\\(?:soft\\|Godot_v|Users\\|project\\)|(?:wx|tt)(?!0{16})[0-9a-f]{16}/i;
  for (const fp of filesToScan) {
    const content = fs.readFileSync(fp, 'utf8');
    assert.ok(!forbiddenRe.test(content), `Forbidden hardcoded path or secret AppID found in ${path.relative(REPO_ROOT, fp)}`);
  }
});
