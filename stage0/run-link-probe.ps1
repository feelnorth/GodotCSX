param(
    [string]$Repo = (Split-Path -Parent $PSScriptRoot),
    [string]$GodotTsxRoot = "E:\project\cocos\workspace\godot\JsBradge",
    [string]$RuntimePack = "10.0.10"
)

$ErrorActionPreference = "Stop"
$emsdk = Join-Path $GodotTsxRoot ".tools\emsdk"
$emcc = Join-Path $emsdk "upstream\emscripten\emcc.bat"
$runtime = Join-Path $Repo "stage0\dotnet-probe\runtime-pack-$RuntimePack\runtimes\browser-wasm\native"
$source = Join-Path $Repo "stage0\dotnet-probe\minimal-main.c"
$outDir = Join-Path $Repo "stage0\results\link-probe"
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$env:EM_CONFIG = Join-Path $emsdk ".emscripten"
$env:PATH = (Join-Path $emsdk "node\22.16.0_64bit\bin") + ";" + $env:PATH

function Invoke-Probe([string]$Name, [string[]]$Arguments) {
    $output = Join-Path $outDir "$Name.raw.txt"
    & $emcc @Arguments 1>$output 2>&1
    $code = $LASTEXITCODE
    "exit_code=$code" | Add-Content -LiteralPath $output -Encoding utf8
    return $code
}

$baseline = Join-Path $outDir "baseline.wasm"
$jsArchive = Join-Path $runtime "libmono-wasm-eh-js.a"
$wasmArchive = Join-Path $runtime "libmono-wasm-eh-wasm.a"
$combined = Join-Path $outDir "eh-archives.wasm"
$jsOnly = Join-Path $outDir "eh-js-default.wasm"
$wasmOnly = Join-Path $outDir "eh-wasm-archive.wasm"
$badFlag = Join-Path $outDir "eh-js-no-wasm-flag.wasm"

Invoke-Probe "baseline" @($source, "-O0", "-sSUPPORT_LONGJMP=emscripten", "-sERROR_ON_UNDEFINED_SYMBOLS=1", "-o", $baseline) | Out-Null
$wholeJs = "-Wl,--whole-archive,$jsArchive,--no-whole-archive"
Invoke-Probe "eh-js-default" @($source, "-O0", "-sSUPPORT_LONGJMP=emscripten", "-sERROR_ON_UNDEFINED_SYMBOLS=1", $wholeJs, "-o", $jsOnly) | Out-Null
$wholeWasmEh = "-Wl,--whole-archive,$wasmArchive,--no-whole-archive"
Invoke-Probe "eh-wasm-archive" @($source, "-O0", "-fwasm-exceptions", "-sSUPPORT_LONGJMP=wasm", "-sERROR_ON_UNDEFINED_SYMBOLS=0", $wholeWasmEh, "-o", $wasmOnly) | Out-Null
$wholeJs = "-Wl,--whole-archive,$jsArchive,--no-whole-archive"
Invoke-Probe "eh-js-no-wasm-flag" @($source, "-O0", "-fno-exceptions", "-fno-wasm-exceptions", "-sSUPPORT_LONGJMP=emscripten", "-sERROR_ON_UNDEFINED_SYMBOLS=1", $wholeJs, "-o", $badFlag) | Out-Null
$wholeJs = "-Wl,--whole-archive,$jsArchive,--no-whole-archive"
$wholeWasm = "-Wl,--whole-archive,$wasmArchive,--no-whole-archive"
Invoke-Probe "eh-archives" @($source, "-O0", "-sSUPPORT_LONGJMP=emscripten", "-sERROR_ON_UNDEFINED_SYMBOLS=1", $wholeJs, $wholeWasm, "-o", $combined) | Out-Null

Write-Output "Baseline: $baseline"
Write-Output "EH-JS archive probe: $jsOnly"
Write-Output "EH-Wasm archive probe: $wasmOnly"
Write-Output "-fno-wasm-exceptions argument probe: $badFlag"
Write-Output "Combined EH probe: $combined"
exit 0
