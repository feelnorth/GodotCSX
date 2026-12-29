const fs = require('node:fs');
const path = require('node:path');

function readOption(name) {
  const index = process.argv.indexOf(name);
  if (index < 0 || !process.argv[index + 1]) throw new Error(`Missing required option ${name}`);
  return process.argv[index + 1];
}

const inputPath = path.resolve(readOption('--sdk-imports'));
const outputPath = path.resolve(readOption('--output'));
const miniGameHost = process.argv.includes('--mini-game-host');
const input = fs.readFileSync(inputPath, 'utf8');
const table = input.match(/"mono_wasm_imports"\s*:\s*\{([\s\S]*?)\r?\n\}/);
if (!table) throw new Error('Could not find mono_wasm_imports in the Microsoft runtime package.');
const imports = Array.from(table[1].matchAll(/"([^"]+)"\s*:\s*\d+/g), match => match[1]);
if (imports.length !== 33) throw new Error(`Expected 33 Mono imports, found ${imports.length}.`);

const implementations = [
  {
    names: ['mono_wasm_schedule_timer', 'SystemJS_ScheduleTimerImpl'],
    body: miniGameHost
      ? 'function (delay) { GodotCSXMiniGameTimers.schedule(delay); }'
      : 'function (delay) { setTimeout(function () { _mono_wasm_execute_timer(); }, Math.max(0, delay)); }',
    dependencies: miniGameHost ? ['$GodotCSXMiniGameTimers'] : ['mono_wasm_execute_timer'],
  },
  {
    names: ['schedule_background_exec', 'SystemJS_ScheduleBackgroundJobImpl'],
    body: miniGameHost
      ? 'function () { GodotCSXMiniGameTimers.scheduleBackground(); }'
      : 'function () { setTimeout(function () { _mono_background_exec(); }, 0); }',
    dependencies: miniGameHost ? ['$GodotCSXMiniGameTimers'] : ['mono_background_exec'],
  },
  { names: ['mono_wasm_asm_loaded'], body: 'function () {}' },
  { names: ['mono_wasm_free_method_data'], body: 'function () {}' },
  {
    names: ['mono_wasm_trace_logger'],
    body: 'function (domain, level, message, fatal) { var text = UTF8ToString(message); if (fatal) { console.error(text); } else { console.log(text); } }',
    dependencies: ['$UTF8ToString'],
  },
  {
    names: ['mono_wasm_browser_entropy', 'SystemJS_RandomBytes'],
    body: 'function (buffer, length) { if (!globalThis.crypto || !globalThis.crypto.getRandomValues) return -1; var bytes = HEAPU8.subarray(buffer >>> 0, (buffer >>> 0) + length); for (var offset = 0; offset < length; offset += 65536) { globalThis.crypto.getRandomValues(bytes.subarray(offset, Math.min(offset + 65536, length))); } return 0; }',
  },
  { names: ['mono_wasm_process_current_pid', 'SystemJS_GetCurrentProcessId'], body: 'function () { return 1; }' },
  { names: ['mono_wasm_console_clear', 'SystemJS_ConsoleClear'], body: 'function () { console.clear(); }' },
];

const handled = [];
const output = ['// Generated from the selected Microsoft Mono runtime pack.', 'mergeInto(LibraryManager.library, {'];
for (const name of imports) {
  const implementation = implementations.find(entry => entry.names.includes(name));
  if (implementation) {
    output.push(`  ${JSON.stringify(name)}: ${implementation.body},`);
    if (implementation.dependencies) {
      output.push(`  ${JSON.stringify(name + '__deps')}: ${JSON.stringify(implementation.dependencies)},`);
    }
    handled.push(name);
  } else {
    output.push(`  ${JSON.stringify(name)}: function () { throw new Error(${JSON.stringify('Unsupported Mono import: ' + name)}); },`);
  }
}
output.push('});', '');
fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, output.join('\n'));
console.log(JSON.stringify({ inputPath, outputPath, importCount: imports.length, implemented: handled, unsupported: imports.filter(name => !handled.includes(name)) }, null, 2));
