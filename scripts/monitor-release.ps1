$ErrorActionPreference = 'Stop'
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1"
Add-Type -AssemblyName System.IO.Compression.FileSystem
$root = Split-Path $PSScriptRoot
$release = Join-Path $root '.tmp\release'
$dist = Join-Path $root 'node_modules\electron\dist'
$version = (Get-Content -LiteralPath "$root\package.json" -Raw -Encoding UTF8 | ConvertFrom-Json).version
if ($version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+([-+][a-zA-Z0-9.+-]+)?$') { throw 'Invalid release version' }
$archive = Join-Path $release "AgentMeter-$version-win-x64.zip"
$stage = Join-Path $release ('package-' + [guid]::NewGuid())
$payload = Join-Path $stage 'payload'
$app = Join-Path $payload 'resources\app'
$runtime = @(
    'LICENSE', 'LICENSES.chromium.html', 'chrome_100_percent.pak', 'chrome_200_percent.pak',
    'd3dcompiler_47.dll', 'dxcompiler.dll', 'ffmpeg.dll', 'icudtl.dat', 'resources.pak',
    'snapshot_blob.bin', 'v8_context_snapshot.bin', 'version', 'vk_swiftshader.dll',
    'vk_swiftshader_icd.json', 'vulkan-1.dll'
)
$desktop = @('monitor.cjs', 'monitor-app.cjs', 'monitor-botheart.cjs', 'monitor-lifetime.cjs', 'monitor-preload.cjs',
    'monitor-hud.cjs', 'monitor-hud-preload.cjs', 'monitor-glass.cjs', 'glass-material.cjs', 'monitor-watch.cjs', 'monitor-prices.mjs', 'official-prices.mjs')
$web = @('monitor.html', 'monitor.css', 'monitor.js', 'analytics.js', 'monitor-panel.js', 'pricing.js', 'budget.js', 'amount.js', 'insights.js',
    'monitor-controls.js', 'monitor-hud.html', 'monitor-hud.css', 'monitor-hud.js',
    'scenarios.js', 'scenario-panel.js', 'session-flow.js', 'session-flow.css', 'digest-panel.js', 'token-format.js')
Push-Location -LiteralPath $root
try {
    if ((Test-Path -LiteralPath $archive) -or (Test-Path -LiteralPath "$archive.sha256")) { throw "Release already exists: $archive" }
    foreach ($dir in @("$app\.tmp", "$app\desktop", "$app\web", "$payload\locales")) {
        [void][IO.Directory]::CreateDirectory($dir)
    }
    $glass = '@hicccc77\electron-liquid-glass'
    foreach ($module in @($glass, 'node-gyp-build')) {
        $dest = "$app\node_modules\$module"
        [void][IO.Directory]::CreateDirectory($dest)
        foreach ($file in @('index.js','package.json','LICENSE')) {
            Copy-Item -LiteralPath "$root\node_modules\$module\$file" $dest
        }
    }
    Copy-Item -LiteralPath "$root\node_modules\node-gyp-build\node-gyp-build.js" "$app\node_modules\node-gyp-build"
    $native = "$glass\prebuilds\win32-x64"
    [void][IO.Directory]::CreateDirectory("$app\node_modules\$native")
    Copy-Item -LiteralPath "$root\node_modules\$native\@hicccc77+electron-liquid-glass.node" "$app\node_modules\$native"
    foreach ($file in $runtime) { Copy-Item -LiteralPath "$dist\$file" $payload }
    Copy-Item -LiteralPath "$dist\electron.exe" "$payload\AgentMeter.exe"
    Copy-Item -LiteralPath "$dist\electron_wer.dll" "$payload\AgentMeter_wer.dll"
    Copy-Item "$dist\locales\*.pak" "$payload\locales"
    foreach ($file in $desktop) { Copy-Item -LiteralPath "$root\desktop\$file" "$app\desktop" }
    foreach ($file in $web) { Copy-Item -LiteralPath "$root\web\$file" "$app\web" }
    & bun build src/monitor/worker.ts --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --outfile "$app\.tmp\monitor-worker.exe"
    if ($LASTEXITCODE -ne 0) { throw 'Worker build failed' }
    @{ name = 'agentmeter'; productName = 'AgentMeter'; version = $version; main = 'desktop/monitor.cjs'; type = 'module' } |
        ConvertTo-Json | Set-Content -LiteralPath "$app\package.json" -Encoding ASCII
    $hashes = @{}
    Get-ChildItem -LiteralPath $payload -File -Recurse -Force | ForEach-Object {
        $hashes[$_.FullName.Substring($payload.Length + 1)] = (Get-FileHash -LiteralPath $_.FullName).Hash
    }
    $hashes | ConvertTo-Json | Set-Content -LiteralPath "$stage\files.json" -Encoding UTF8
    Copy-Item -LiteralPath "$PSScriptRoot\monitor-install.ps1" $stage
    Copy-Item -LiteralPath "$PSScriptRoot\monitor-install.cmd" "$stage\Install.cmd"
    [IO.Compression.ZipFile]::CreateFromDirectory($stage, "$stage.zip", [IO.Compression.CompressionLevel]::Optimal, $false)
    Move-Item -LiteralPath "$stage.zip" -Destination $archive
    $hash = (Get-FileHash -LiteralPath $archive).Hash
    "$hash  $([IO.Path]::GetFileName($archive))" | Set-Content -LiteralPath "$archive.sha256" -Encoding ASCII
    Write-Output $archive
} finally {
    Pop-Location
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
    if (Test-Path -LiteralPath "$stage.zip") { Remove-Item -LiteralPath "$stage.zip" -Force }
}
