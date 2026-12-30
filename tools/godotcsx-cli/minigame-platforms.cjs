'use strict';

const fs = require('node:fs');
const path = require('node:path');

const BYTES_PER_MB = 1048576;

const MINIGAME_PLATFORMS = Object.freeze({
  wechat: Object.freeze({
    id: 'wechat',
    displayName: 'WeChat MiniGame',
    displayNameZh: '微信小游戏',
    family: 'minigame',
    apiNamespace: 'wx',
    wasmGlobal: 'WXWebAssembly',
    userDataProtocol: 'wxfile://usr',
    configFile: 'project.config.json',
    placeholderAppId: 'touristappid',
    realAppIdPattern: /^wx[0-9a-f]{16}$/i,
    objectArgStorage: false,
    lowercaseSubpackages: false,
    supportsPcKeyboardBridge: false,
    devtoolsSupported: true,
    outputSubdir: 'wechat-minigame',
    quotasMB: Object.freeze({
      maxMainPackageMB: 4.0,
      maxSubpackageMB: 20.0,
      maxTotalPackageMB: 30.0,
    }),
  }),
  douyin: Object.freeze({
    id: 'douyin',
    displayName: 'Douyin MiniGame',
    displayNameZh: '抖音小游戏',
    family: 'minigame',
    apiNamespace: 'tt',
    wasmGlobal: 'TTWebAssembly',
    userDataProtocol: 'ttfile://user',
    configFile: 'project.config.json',
    placeholderAppId: 'tt0000000000000000',
    realAppIdPattern: /^tt[0-9a-f]{16}$/i,
    objectArgStorage: false,
    lowercaseSubpackages: false,
    supportsPcKeyboardBridge: true,
    devtoolsSupported: true,
    outputSubdir: 'douyin-minigame',
    quotasMB: Object.freeze({
      maxMainPackageMB: 4.0,
      maxSubpackageMB: 20.0,
      maxTotalPackageMB: 30.0,
    }),
  }),
  kuaishou: Object.freeze({
    id: 'kuaishou',
    displayName: 'Kuaishou MiniGame',
    displayNameZh: '快手小游戏',
    family: 'minigame',
    apiNamespace: 'ks',
    wasmGlobal: 'WebAssembly',
    userDataProtocol: 'ksfile://usr',
    configFile: 'project.config.json',
    placeholderAppId: 'ks0000000000000000',
    realAppIdPattern: /^ks[0-9a-f]{16}$/i,
    objectArgStorage: false,
    lowercaseSubpackages: false,
    supportsPcKeyboardBridge: false,
    devtoolsSupported: false,
    outputSubdir: 'kuaishou-minigame',
    quotasMB: Object.freeze({
      maxMainPackageMB: 4.0,
      maxSubpackageMB: 20.0,
      maxTotalPackageMB: 30.0,
    }),
  }),
  bilibili: Object.freeze({
    id: 'bilibili',
    displayName: 'Bilibili MiniGame',
    displayNameZh: '哔哩哔哩小游戏',
    family: 'minigame',
    apiNamespace: 'bl',
    wasmGlobal: 'WebAssembly',
    userDataProtocol: 'blfile://usr',
    configFile: 'project.config.json',
    placeholderAppId: 'biligame00000000',
    realAppIdPattern: /^biligame[0-9a-f]{8,}$/i,
    objectArgStorage: false,
    lowercaseSubpackages: false,
    supportsPcKeyboardBridge: false,
    devtoolsSupported: false,
    outputSubdir: 'bilibili-minigame',
    quotasMB: Object.freeze({
      maxMainPackageMB: 4.0,
      maxSubpackageMB: 20.0,
      maxTotalPackageMB: 30.0,
    }),
  }),
  qq: Object.freeze({
    id: 'qq',
    displayName: 'QQ MiniGame',
    displayNameZh: 'QQ 小游戏',
    family: 'minigame',
    apiNamespace: 'qq',
    wasmGlobal: 'WebAssembly',
    userDataProtocol: 'qqfile://usr',
    configFile: 'project.config.json',
    placeholderAppId: '1100000000',
    realAppIdPattern: null,
    objectArgStorage: false,
    lowercaseSubpackages: false,
    supportsPcKeyboardBridge: false,
    devtoolsSupported: false,
    outputSubdir: 'qq-minigame',
    quotasMB: Object.freeze({
      maxMainPackageMB: 4.0,
      maxSubpackageMB: 20.0,
      maxTotalPackageMB: 30.0,
    }),
  }),
  alipay: Object.freeze({
    id: 'alipay',
    displayName: 'Alipay MiniGame',
    displayNameZh: '支付宝小游戏',
    family: 'minigame',
    apiNamespace: 'my',
    wasmGlobal: 'WebAssembly',
    userDataProtocol: 'https://usr',
    configFile: 'mini.project.json',
    placeholderAppId: '2021000000000000',
    realAppIdPattern: null,
    objectArgStorage: true,
    lowercaseSubpackages: false,
    supportsPcKeyboardBridge: false,
    devtoolsSupported: false,
    outputSubdir: 'alipay-minigame',
    quotasMB: Object.freeze({
      maxMainPackageMB: 4.0,
      maxSubpackageMB: 16.0,
      maxTotalPackageMB: 20.0,
    }),
  }),
  taobao: Object.freeze({
    id: 'taobao',
    displayName: 'Taobao MiniGame',
    displayNameZh: '淘宝小游戏',
    family: 'minigame',
    apiNamespace: 'my',
    wasmGlobal: 'WebAssembly',
    userDataProtocol: 'https://usr',
    configFile: 'mini.project.json',
    placeholderAppId: '3000000000000000',
    realAppIdPattern: null,
    objectArgStorage: true,
    lowercaseSubpackages: false,
    supportsPcKeyboardBridge: false,
    devtoolsSupported: false,
    outputSubdir: 'taobao-minigame',
    quotasMB: Object.freeze({
      maxMainPackageMB: 4.0,
      maxSubpackageMB: 16.0,
      maxTotalPackageMB: 20.0,
    }),
  }),
  meituan: Object.freeze({
    id: 'meituan',
    displayName: 'Meituan MiniGame',
    displayNameZh: '美团小游戏',
    family: 'minigame',
    apiNamespace: 'mt',
    wasmGlobal: 'WebAssembly',
    userDataProtocol: 'mtfile://usr',
    configFile: 'project.config.json',
    placeholderAppId: 'mt00000000000000',
    realAppIdPattern: /^mt[0-9a-f]{14,}$/i,
    objectArgStorage: false,
    lowercaseSubpackages: true,
    supportsPcKeyboardBridge: false,
    devtoolsSupported: false,
    outputSubdir: 'meituan-minigame',
    quotasMB: Object.freeze({
      maxMainPackageMB: 4.0,
      maxSubpackageMB: 16.0,
      maxTotalPackageMB: 20.0,
    }),
  }),
  oppo: Object.freeze({
    id: 'oppo',
    displayName: 'OPPO QuickGame',
    displayNameZh: 'OPPO 小游戏 (.rpk)',
    family: 'quickgame-rpk',
    apiNamespace: 'qg',
    wasmGlobal: 'WebAssembly',
    userDataProtocol: 'internal://files',
    configFile: 'manifest.json',
    minPlatformVersion: 1090,
    placeholderAppId: 'com.godotcsx.oppo.demo',
    realAppIdPattern: null,
    objectArgStorage: false,
    lowercaseSubpackages: false,
    supportsPcKeyboardBridge: false,
    devtoolsSupported: false,
    outputSubdir: 'oppo-quickgame',
    quotasMB: Object.freeze({
      maxMainPackageMB: 4.0,
      maxSubpackageMB: 16.0,
      maxTotalPackageMB: 20.0,
    }),
  }),
  vivo: Object.freeze({
    id: 'vivo',
    displayName: 'vivo QuickGame',
    displayNameZh: 'vivo 小游戏 (.rpk)',
    family: 'quickgame-rpk',
    apiNamespace: 'qg',
    wasmGlobal: 'WebAssembly',
    userDataProtocol: 'internal://files',
    configFile: 'manifest.json',
    extraConfigFile: 'minigame.config.json',
    minPlatformVersion: 1080,
    placeholderAppId: 'com.godotcsx.vivo.demo',
    realAppIdPattern: null,
    objectArgStorage: false,
    lowercaseSubpackages: false,
    supportsPcKeyboardBridge: false,
    devtoolsSupported: false,
    outputSubdir: 'vivo-quickgame',
    quotasMB: Object.freeze({
      maxMainPackageMB: 4.0,
      maxSubpackageMB: 16.0,
      maxTotalPackageMB: 20.0,
    }),
  }),
  xiaomi: Object.freeze({
    id: 'xiaomi',
    displayName: 'Xiaomi QuickGame',
    displayNameZh: '小米快游戏 (.rpk)',
    family: 'quickgame-rpk',
    apiNamespace: 'qg',
    wasmGlobal: 'WebAssembly',
    userDataProtocol: 'internal://files',
    configFile: 'manifest.json',
    minPlatformVersion: 1080,
    placeholderAppId: 'com.godotcsx.xiaomi.demo',
    realAppIdPattern: null,
    objectArgStorage: false,
    lowercaseSubpackages: false,
    supportsPcKeyboardBridge: false,
    devtoolsSupported: false,
    outputSubdir: 'xiaomi-quickgame',
    quotasMB: Object.freeze({
      maxMainPackageMB: 4.0,
      maxSubpackageMB: 16.0,
      maxTotalPackageMB: 20.0,
    }),
  }),
  huawei: Object.freeze({
    id: 'huawei',
    displayName: 'Huawei QuickGame',
    displayNameZh: '华为快游戏 (.rpk)',
    family: 'quickgame-rpk',
    apiNamespace: 'qg',
    wasmGlobal: 'WebAssembly',
    userDataProtocol: 'internal://files',
    configFile: 'manifest.json',
    minPlatformVersion: 1078,
    placeholderAppId: 'com.godotcsx.huawei.demo',
    realAppIdPattern: null,
    objectArgStorage: false,
    lowercaseSubpackages: false,
    supportsPcKeyboardBridge: false,
    devtoolsSupported: false,
    outputSubdir: 'huawei-quickgame',
    quotasMB: Object.freeze({
      maxMainPackageMB: 4.0,
      maxSubpackageMB: 16.0,
      maxTotalPackageMB: 20.0,
    }),
  }),
  honor: Object.freeze({
    id: 'honor',
    displayName: 'Honor QuickGame',
    displayNameZh: '荣耀快游戏 (.rpk)',
    family: 'quickgame-rpk',
    apiNamespace: 'qg',
    wasmGlobal: 'WebAssembly',
    userDataProtocol: 'internal://files',
    configFile: 'manifest.json',
    minPlatformVersion: 1078,
    placeholderAppId: 'com.godotcsx.honor.demo',
    realAppIdPattern: null,
    objectArgStorage: false,
    lowercaseSubpackages: false,
    supportsPcKeyboardBridge: false,
    devtoolsSupported: false,
    outputSubdir: 'honor-quickgame',
    quotasMB: Object.freeze({
      maxMainPackageMB: 4.0,
      maxSubpackageMB: 16.0,
      maxTotalPackageMB: 20.0,
    }),
  }),
});

const ALL_MINIGAME_PLATFORM_IDS = Object.freeze(Object.keys(MINIGAME_PLATFORMS));
const QUICKGAME_RPK_PLATFORM_IDS = Object.freeze(
  ALL_MINIGAME_PLATFORM_IDS.filter(id => MINIGAME_PLATFORMS[id].family === 'quickgame-rpk')
);
const MINIPROGRAM_PLATFORM_IDS = Object.freeze(
  ALL_MINIGAME_PLATFORM_IDS.filter(id => MINIGAME_PLATFORMS[id].family === 'minigame')
);

const PLACEHOLDER_APP_IDS = new Set(
  Object.values(MINIGAME_PLATFORMS).map(spec => spec.placeholderAppId.toLowerCase())
);

function getPlatformSpec(platformId) {
  const key = String(platformId || 'wechat').trim().toLowerCase();
  const spec = MINIGAME_PLATFORMS[key];
  if (!spec) {
    throw new Error(
      `Unsupported --platform '${platformId}'. Supported 13 platforms: ${ALL_MINIGAME_PLATFORM_IDS.join(', ')}`
    );
  }
  return spec;
}

function isPlaceholderAppId(appId) {
  const cleaned = String(appId || '').trim().toLowerCase();
  if (!cleaned) return true;
  if (PLACEHOLDER_APP_IDS.has(cleaned)) return true;
  if (/^(wx|tt|ks|mt|biligame)0{8,}$/i.test(cleaned)) return true;
  if (/^test|demo|placeholder|tourist/i.test(cleaned)) return true;
  return false;
}

function isLikelyRealSecretAppId(appId) {
  const cleaned = String(appId || '').trim();
  if (!cleaned || isPlaceholderAppId(cleaned)) return false;
  return /^(wx|tt)[0-9a-f]{16}$/i.test(cleaned);
}

function buildPlatformConfigFiles(spec, options = {}) {
  const projectName = String(options.projectName || 'GodotCSXGame').trim();
  const appId = String(options.appId || spec.placeholderAppId).trim() || spec.placeholderAppId;
  const orientation = String(options.orientation || 'landscape').trim().toLowerCase() === 'portrait'
    ? 'portrait'
    : 'landscape';
  const subpackages = Array.isArray(options.subpackages) ? options.subpackages : [];
  const packageName = String(options.packageName || spec.placeholderAppId).trim() || spec.placeholderAppId;
  const versionName = String(options.versionName || '1.0.0').trim();
  const versionCode = Number(options.versionCode || 1);

  const files = {};

  if (spec.family === 'quickgame-rpk') {
    const manifest = {
      package: packageName,
      name: projectName,
      icon: '/logo.png',
      versionName,
      versionCode,
      minPlatformVersion: spec.minPlatformVersion || 1080,
      orientation,
      type: 'game',
      config: {
        logLevel: 'log',
      },
      subpackages: subpackages.map(sp => ({
        name: sp.name,
        root: sp.root,
      })),
    };
    files['manifest.json'] = `${JSON.stringify(manifest, null, 2)}\n`;

    if (spec.id === 'vivo') {
      const vivoCfg = {
        externs: [],
        subpackages: subpackages.map(sp => ({
          name: sp.name,
          root: sp.root,
        })),
      };
      files['minigame.config.json'] = `${JSON.stringify(vivoCfg, null, 2)}\n`;
    }
    return files;
  }

  // MiniGame family: game.json + platform project config
  const gameJson = {
    deviceOrientation: orientation,
    showStatusBar: false,
    subpackages: subpackages.map(sp => ({
      name: spec.lowercaseSubpackages ? String(sp.name).toLowerCase() : sp.name,
      root: spec.lowercaseSubpackages ? String(sp.root).toLowerCase() : sp.root,
    })),
  };
  files['game.json'] = `${JSON.stringify(gameJson, null, 2)}\n`;

  if (spec.configFile === 'mini.project.json') {
    const miniCfg = {
      format: 2,
      miniprogramRoot: './',
      compileType: 'game',
      appid: appId,
      projectname: projectName,
      compileOptions: {
        component2: false,
        typescript: false,
        less: false,
        globalObjectMode: 'enable',
      },
      uploadExclude: ['**/*.map', '**/*.pdb', '**/*.pem'],
    };
    files['mini.project.json'] = `${JSON.stringify(miniCfg, null, 2)}\n`;
  } else {
    const projCfg = {
      description: `${spec.displayName} project generated by GodotCSX Commercial v1.1`,
      compileType: 'game',
      appid: appId,
      projectname: projectName,
      setting: {
        urlCheck: false,
        es6: false,
        enhance: false,
        postcss: false,
        minified: false,
        uglifyFileName: false,
        babelSetting: {
          ignore: [],
          disablePlugins: [],
          outputPath: '',
        },
      },
      packOptions: {
        ignore: [
          { type: 'suffix', value: '.pdb' },
          { type: 'suffix', value: '.pem' },
          { type: 'suffix', value: '.keystore' },
        ],
      },
    };
    if (spec.id === 'douyin') {
      projCfg.setting.newFeature = true;
      projCfg.setting.autoAudits = false;
      projCfg.setting.checkInvalidKey = true;
    }
    files['project.config.json'] = `${JSON.stringify(projCfg, null, 2)}\n`;
  }

  return files;
}

/**
 * Dynamically detects local Douyin DevTools executable across environment variables
 * and mounted Windows drive letters without hardcoding any machine-specific drive paths.
 */
function detectDouyinDevToolsExe() {
  const candidates = [];
  if (process.env.GODOTCSX_DOUYIN_DEVTOOLS_EXE) {
    candidates.push(process.env.GODOTCSX_DOUYIN_DEVTOOLS_EXE);
  }
  if (process.env.BYTEDANCE_DEVTOOLS_EXE) {
    candidates.push(process.env.BYTEDANCE_DEVTOOLS_EXE);
  }

  const exeNames = ['抖音开发者工具.exe', 'bytedanceide.exe', 'DouyinDevTools.exe'];

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || '';
    const programFiles = process.env.ProgramFiles || '';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || '';
    const baseRoots = [localAppData, programFiles, programFilesX86].filter(Boolean);

    const relDirs = [
      ['Programs', '抖音开发者工具'],
      ['抖音开发者工具'],
      ['ByteDance', '抖音开发者工具'],
      ['Tencent', '抖音开发者工具'],
      ['bytedanceide'],
    ];

    for (const root of baseRoots) {
      for (const parts of relDirs) {
        for (const exe of exeNames) {
          candidates.push(path.join(root, ...parts, exe));
        }
      }
    }

    // Scan all mounted fixed drive letters (C:..Z:) dynamically across common top-level tool dirs (depth <= 2)
    for (let code = 67; code <= 90; code++) {
      const driveRoot = `${String.fromCharCode(code)}:\\`;
      try {
        if (!fs.existsSync(driveRoot)) continue;
      } catch {
        continue;
      }
      for (const exe of exeNames) {
        candidates.push(path.join(driveRoot, 'Program Files', '抖音开发者工具', exe));
        candidates.push(path.join(driveRoot, 'Program Files (x86)', '抖音开发者工具', exe));
        candidates.push(path.join(driveRoot, '抖音开发者工具', exe));
      }
      // Inspect 1st-level directories on each drive dynamically for installed IDE folders
      let topEntries = [];
      try {
        topEntries = fs.readdirSync(driveRoot, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of topEntries) {
        if (!ent.isDirectory()) continue;
        const lower = ent.name.toLowerCase();
        if (lower === 'windows' || lower === '$recycle.bin' || lower === 'system volume information') continue;
        const level1 = path.join(driveRoot, ent.name);
        for (const exe of exeNames) {
          candidates.push(path.join(level1, exe));
        }
        let subEntries = [];
        try {
          subEntries = fs.readdirSync(level1, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const sub of subEntries) {
          if (!sub.isDirectory()) continue;
          if (!/抖音|douyin|byted|ttide|miniprogram-ide/i.test(sub.name)) continue;
          for (const exe of exeNames) {
            candidates.push(path.join(level1, sub.name, exe));
          }
        }
      }
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/bytedanceide.app/Contents/MacOS/bytedanceide');
    candidates.push('/Applications/抖音开发者工具.app/Contents/MacOS/抖音开发者工具');
  }

  for (const cand of candidates) {
    try {
      if (cand && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        return path.resolve(cand);
      }
    } catch {}
  }
  return null;
}

function buildDouyinLaunchUri(projectDir) {
  const abs = path.resolve(String(projectDir || ''));
  return `bytedanceide:?path=${encodeURIComponent(abs)}&project-type=microgame`;
}

module.exports = {
  BYTES_PER_MB,
  MINIGAME_PLATFORMS,
  ALL_MINIGAME_PLATFORM_IDS,
  QUICKGAME_RPK_PLATFORM_IDS,
  MINIPROGRAM_PLATFORM_IDS,
  getPlatformSpec,
  isPlaceholderAppId,
  isLikelyRealSecretAppId,
  buildPlatformConfigFiles,
  detectDouyinDevToolsExe,
  buildDouyinLaunchUri,
};
