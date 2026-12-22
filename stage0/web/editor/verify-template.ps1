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
        [ordered]@{ name = $name; bytes = $matchesInZip[0].Length; sha256 = $hash }
    }
} finally { $zip.Dispose() }
[ordered]@{ zipSha256 = (Get-FileHash -LiteralPath $archive).Hash; entries = $entries } |
    ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $Run "template-zip.json") -Encoding utf8
