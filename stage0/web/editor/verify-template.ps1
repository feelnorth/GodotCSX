[CmdletBinding()]
param([Parameter(Mandatory)][string]$Run)

$ErrorActionPreference = "Stop"
# Use the archived ZIP even on resume. The next SCons invocation overwrites bin/.
$archive = Join-Path $Run "template.zip"
$zip = [IO.Compression.ZipFile]::OpenRead($archive)
try {
    $entries = foreach ($name in "godot.js", "godot.wasm") {
        $matchesInZip = @($zip.Entries | Where-Object { $_.FullName -ceq $name })
        if ($matchesInZip.Count -ne 1) { throw "Expected one $name in $archive." }
        $stream = $matchesInZip[0].Open()
        try { $hash = (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash }
        finally { $stream.Dispose() }
        if ($hash -ne (Get-FileHash -LiteralPath (Join-Path $Run "web/$name")).Hash) {
            throw "Template ZIP does not match $Run/web/$name"
        }
        [ordered]@{
            name = $name
            bytes = $matchesInZip[0].Length
            rawMB = [Math]::Round($matchesInZip[0].Length / 1048576.0, 3)
            sha256 = $hash
        }
    }
} finally { $zip.Dispose() }

$godotRuntimeInfo = $null
$runtimeJsPath = Join-Path $Run "web/godot.runtime.js"
if (Test-Path -LiteralPath $runtimeJsPath -PathType Leaf) {
    $jsBytes = [IO.File]::ReadAllBytes((Join-Path $Run "web/godot.js"))
    $rtBytes = [IO.File]::ReadAllBytes($runtimeJsPath)
    if ($rtBytes.Length -eq 0 -or $rtBytes.Length -gt $jsBytes.Length) {
        throw "Invalid web/godot.runtime.js length relative to web/godot.js."
    }
    for ($i = 0; $i -lt $rtBytes.Length; $i++) {
        if ($jsBytes[$i] -ne $rtBytes[$i]) {
            throw "web/godot.runtime.js does not match prefix of template.zip godot.js at byte $i."
        }
    }
    $runtimeHash = (Get-FileHash -LiteralPath $runtimeJsPath -Algorithm SHA256).Hash
    $templateHashesPath = Join-Path $Run "template-hashes.json"
    if (Test-Path -LiteralPath $templateHashesPath -PathType Leaf) {
        $recorded = @(Get-Content -LiteralPath $templateHashesPath -Raw | ConvertFrom-Json |
            Where-Object { [IO.Path]::GetFullPath($_.path) -eq [IO.Path]::GetFullPath($runtimeJsPath) })
        if ($recorded.Count -ne 1 -or $recorded[0].sha256.ToUpperInvariant() -ne $runtimeHash.ToUpperInvariant()) {
            throw "web/godot.runtime.js SHA-256 does not match template-hashes.json."
        }
    }
    $godotRuntimeInfo = [ordered]@{
        name = "godot.runtime.js"
        bytes = $rtBytes.Length
        rawMB = [Math]::Round($rtBytes.Length / 1048576.0, 3)
        sha256 = $runtimeHash
        matchesTemplateJsPrefix = $true
    }
}

$result = [ordered]@{
    zipSha256 = (Get-FileHash -LiteralPath $archive).Hash
    entries = $entries
}
if ($godotRuntimeInfo) {
    $result.godotRuntimeJs = $godotRuntimeInfo
}
$result | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $Run "template-zip.json") -Encoding utf8
