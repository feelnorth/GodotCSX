'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

if (!process.argv[2] || !process.argv[3]) {
  throw new Error('Usage: node build-wechat-minigame.cjs <web-output> <package-output>');
}
const sourceDirectory = path.resolve(process.argv[2]);
const packageDirectory = path.resolve(process.argv[3]);
const workspace = path.resolve(__dirname, '..', '..');
const appId = process.env.GODOTCSX_WECHAT_APP_ID || 'touristappid';
const relativeOutput = path.relative(workspace, packageDirectory);
if (!relativeOutput || relativeOutput.startsWith('..') || path.isAbsolute(relativeOutput)) {
  throw new Error('Place the generated mini-game package in a subdirectory of this repository.');
}
const requiredInputs = ['godot.wasm', 'godot.wasm.br', 'godot.pck', 'godot.js'];
for (const name of requiredInputs) {
  if (!fs.statSync(path.join(sourceDirectory, name)).isFile()) throw new Error(`Missing Web export input: ${name}`);
}
if (fs.existsSync(packageDirectory)) {
  const previousManifest = path.join(packageDirectory, 'package-manifest.json');
  if (!fs.existsSync(previousManifest)) throw new Error('The output directory already exists without a generated package manifest.');
  const resolvedOutput = fs.realpathSync(packageDirectory);
  const resolvedWorkspace = fs.realpathSync(workspace);
  const checkedRelative = path.relative(resolvedWorkspace, resolvedOutput);
  if (!checkedRelative || checkedRelative.startsWith('..') || path.isAbsolute(checkedRelative)) {
    throw new Error('The resolved output directory is outside this repository.');
  }
  fs.rmSync(resolvedOutput, { recursive: true });
}
for (const directory of ['code', 'subpackage/godot', 'subpackage/assets']) {
  fs.mkdirSync(path.join(packageDirectory, directory), { recursive: true });
}
for (const name of ['godot', 'assets']) {
  fs.writeFileSync(path.join(packageDirectory, 'subpackage', name, 'game.js'), "'use strict';\n");
}
for (const name of ['game.js', 'index.js', 'game.json', 'project.config.json', 'README.md']) {
  fs.copyFileSync(path.join(__dirname, name), path.join(packageDirectory, name));
}
fs.copyFileSync(path.join(__dirname, 'runtime.js'), path.join(packageDirectory, 'code/runtime.js'));
fs.copyFileSync(path.join(sourceDirectory, 'godot.wasm.br'), path.join(packageDirectory, 'subpackage/godot/godot.wasm.br'));
fs.copyFileSync(path.join(sourceDirectory, 'godot.pck'), path.join(packageDirectory, 'subpackage/assets/godot.pck'));
for (const name of ['godot.audio.worklet.js', 'godot.audio.position.worklet.js']) {
  const source = path.join(sourceDirectory, name);
  if (fs.existsSync(source)) fs.copyFileSync(source, path.join(packageDirectory, 'code', name));
}
const runtimeSource = fs.readFileSync(path.join(sourceDirectory, 'godot.js'), 'utf8');
let runtime = runtimeSource.replace(/^var Godot=/, 'globalThis.GodotCSXCreateModule=');
if (runtime === runtimeSource) throw new Error('The Godot Web wrapper did not contain the expected module declaration.');
const epilogue = runtime.lastIndexOf('if(typeof exports==="object"');
if (epilogue < 0) throw new Error('The Godot Emscripten module export footer is missing.');
runtime = `${runtime.slice(0, epilogue)}\nmodule.exports = globalThis.GodotCSXCreateModule;\n`;
fs.writeFileSync(path.join(packageDirectory, 'code/godot.runtime.js'), runtime);

const projectConfigPath = path.join(packageDirectory, 'project.config.json');
const projectConfig = JSON.parse(fs.readFileSync(projectConfigPath, 'utf8'));
projectConfig.appid = appId;
projectConfig.packOptions = {
  ignore: ['package-manifest.json', 'README.md', 'chrome-host.raw.json'].map(value => ({ type: 'file', value })),
};
fs.writeFileSync(projectConfigPath, `${JSON.stringify(projectConfig, null, 2)}\n`);

const manifest = { sourceFiles: [], packageFiles: [] };
const excludedPackageFiles = new Set(['package-manifest.json', 'README.md', 'chrome-host.raw.json']);
for (const name of requiredInputs) {
  const bytes = fs.readFileSync(path.join(sourceDirectory, name));
  manifest.sourceFiles.push({ name, rawBytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
}
function enumerate(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) enumerate(file);
    else if (!excludedPackageFiles.has(path.relative(packageDirectory, file).split(path.sep).join('/'))) {
      manifest.packageFiles.push({ path: path.relative(packageDirectory, file).split(path.sep).join('/'), rawBytes: fs.statSync(file).size });
    }
  }
}
enumerate(packageDirectory);
manifest.mainPackageBytes = manifest.packageFiles.filter(item => !item.path.startsWith('subpackage/')).reduce((sum, item) => sum + item.rawBytes, 0);
manifest.subpackageBytes = Object.fromEntries(['godot', 'assets'].map(name => [name, manifest.packageFiles.filter(item => item.path.startsWith(`subpackage/${name}/`)).reduce((sum, item) => sum + item.rawBytes, 0)]));
manifest.totalBytes = manifest.packageFiles.reduce((sum, item) => sum + item.rawBytes, 0);
manifest.measurementExcludes = [...excludedPackageFiles, 'IDE-generated files'];
manifest.systemRandomSource = 'wx.getRandomValues';
manifest.graphicsCanvas = 'wx.createCanvas() / WebGL2 context';
manifest.validation = { chrome: 'pending', wechatDeveloperTools: 'pending', iosDevice: 'pending', androidDevice: 'pending' };
fs.writeFileSync(path.join(packageDirectory, 'package-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(JSON.stringify(manifest, null, 2));
