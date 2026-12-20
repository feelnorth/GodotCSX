'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const executable = path.resolve(process.argv[2] || '');
const projectPath = path.resolve(process.argv[3] || '.generated-checks/work-orders/stage0-round6/wechat-minigame-round6');
const requestedAppId = process.argv[4] || process.env.GODOTCSX_WECHAT_APP_ID;

if (!process.argv[2]) {
  throw new Error('Usage: node open-wechat-devtools-project.cjs <devtools-executable> [project-directory] [appid]');
}
if (!fs.existsSync(executable) || !fs.statSync(executable).isFile()) {
  throw new Error(`WeChat DevTools executable not found: ${executable}`);
}
const configPath = path.join(projectPath, 'project.config.json');
if (!fs.existsSync(configPath)) {
  throw new Error(`Generated mini-game project not found: ${projectPath}`);
}
if (requestedAppId) {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  config.appid = requestedAppId;
  config.setting = { ...config.setting, urlCheck: false };
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
}

const child = spawn(executable, [projectPath], {
  cwd: path.dirname(executable),
  detached: true,
  stdio: 'ignore',
  windowsHide: false,
});
child.unref();
console.log(JSON.stringify({ executable, projectPath, appid: requestedAppId || JSON.parse(fs.readFileSync(configPath, 'utf8')).appid, launched: true }));
