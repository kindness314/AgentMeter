[CmdletBinding()]
param([string]$SigningCertificateSha256, [string]$TimestampServer, [switch]$LocalUnsigned,
    [ValidatePattern('\A[a-zA-Z0-9_-]{1,48}\z')][string]$BuildLabel)
$ErrorActionPreference = 'Stop'
if ($LocalUnsigned -and ($PSBoundParameters.ContainsKey('SigningCertificateSha256') -or $PSBoundParameters.ContainsKey('TimestampServer'))) {
    throw 'Conflicting release options'
}
$sign = !$LocalUnsigned
if ($sign -and $SigningCertificateSha256 -cnotmatch '\A[0-9A-Fa-f]{64}\z') { throw 'Invalid signing certificate SHA256' }
# Windows PowerShell Authenticode requires HTTP. Trust comes from the verified countersignature.
if ($sign) {
    $tsa = $TimestampServer -as [uri]
    if (!$tsa -or !$tsa.IsAbsoluteUri -or !$tsa.IsWellFormedOriginalString() -or $tsa.Scheme -ne 'http' -or
        !$tsa.Host -or $tsa.UserInfo -or $tsa.Fragment) { throw 'Invalid timestamp server' }
}
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1"
Add-Type -AssemblyName System.IO.Compression.FileSystem
$root = Split-Path $PSScriptRoot
$release = Join-Path $root '.tmp\release'
if ($BuildLabel) { $release = Join-Path $release $BuildLabel }
$dist = Join-Path $root 'node_modules\electron\dist'
$version = (Get-Content -LiteralPath "$root\package.json" -Raw -Encoding UTF8 | ConvertFrom-Json).version
if ($version -isnot [string] -or $version -notmatch '\A[0-9]+\.[0-9]+\.[0-9]+([-+][a-zA-Z0-9.+-]+)?\z') { throw 'Invalid release version' }
$suffix = if ($LocalUnsigned) { '-unsigned' } else { '' }
$archiveName = "AgentMeter-$version-win-x64$suffix.zip"
$archive = Join-Path $release $archiveName
$stage = Join-Path $release ('package-' + [guid]::NewGuid())
$stagedArchive = Join-Path $stage $archiveName
$package = Join-Path $stage 'package'
$payload = Join-Path $package 'payload'
$app = Join-Path $payload 'resources\app'
$runtime = @(
    'LICENSE', 'LICENSES.chromium.html', 'chrome_100_percent.pak', 'chrome_200_percent.pak',
    'd3dcompiler_47.dll', 'dxcompiler.dll', 'ffmpeg.dll', 'icudtl.dat', 'resources.pak',
    'snapshot_blob.bin', 'v8_context_snapshot.bin', 'version', 'vk_swiftshader.dll',
    'vk_swiftshader_icd.json', 'vulkan-1.dll'
)
$desktop = @('monitor.cjs', 'monitor-app.cjs', 'monitor-botheart.cjs', 'monitor-lifetime.cjs', 'monitor-preload.cjs',
    'monitor-consent.cjs', 'monitor-isolation.cjs', 'monitor-pipe.cjs',
    'monitor-hud.cjs', 'monitor-hud-preload.cjs', 'monitor-glass.cjs', 'glass-material.cjs', 'monitor-watch.cjs', 'monitor-prices.mjs', 'official-prices.mjs')
$web = @('monitor.html', 'monitor.css', 'monitor.js', 'analytics.js', 'monitor-panel.js', 'pricing.js', 'budget.js', 'amount.js', 'insights.js',
    'usage-diagnosis.js', 'personal-baseline.js', 'session-patterns.js',
    'monitor-controls.js', 'monitor-hud.html', 'monitor-hud.css', 'monitor-hud.js',
    'scenarios.js', 'scenario-panel.js', 'session-flow.js', 'session-flow.css', 'digest-panel.js', 'token-format.js')
Push-Location -LiteralPath $root
try {
    foreach ($path in @($archive, "$archive.sha256", "$archive.sha256.p7m")) {
        if (Test-Path -LiteralPath $path) { throw "Release already exists: $path" }
    }
    if ($sign) {
        Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1"
        if ($PSVersionTable.PSEdition -eq 'Core') { Add-Type -AssemblyName System.Security.Cryptography.Pkcs }
        else { Add-Type -AssemblyName System.Security }
        $sha256 = [Security.Cryptography.SHA256]::Create()
        try {
            $certificates = @(Get-ChildItem -LiteralPath Cert:\CurrentUser\My -CodeSigningCert | Where-Object {
                [BitConverter]::ToString($sha256.ComputeHash($_.RawData)).Replace('-', '') -eq $SigningCertificateSha256
            })
        } finally { $sha256.Dispose() }
        if ($certificates.Count -ne 1 -or !$certificates[0].HasPrivateKey -or !$certificates[0].Verify()) { throw 'Expected one trusted code signing certificate with a private key' }
        $certificate = $certificates[0]
    }
    & "$PSScriptRoot\monitor-sqlcipher.ps1"
    foreach ($dir in @("$app\.tmp", "$app\desktop", "$app\web", "$app\scripts", "$payload\locales")) {
        [void][IO.Directory]::CreateDirectory($dir)
    }
    Copy-Item -LiteralPath "$root\.tmp\e_sqlcipher.dll" "$app\.tmp"
    Copy-Item -LiteralPath "$PSScriptRoot\monitor-sqlcipher.LICENSE" "$payload\SQLCipher.LICENSE"
    Copy-Item -LiteralPath "$PSScriptRoot\monitor-isolation.ps1", "$PSScriptRoot\monitor-isolation.cs" "$app\scripts"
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
    $buildArgs = @("$app\.tmp")
    if ($sign) {
        function Sign-ReleaseFile([string]$file) {
            $signed = Set-AuthenticodeSignature -LiteralPath $file -Certificate $certificate -HashAlgorithm SHA256 -TimestampServer $TimestampServer
            if ($signed.Status -ne 'Valid') { throw "Authenticode signing failed: $file" }
            & "$PSScriptRoot\monitor-verify-timestamp.ps1" -File $file -CertificateSha256 $SigningCertificateSha256
        }
        # The worker embeds the SHA-256 of the final Authenticode-signed DLL.
        & bun scripts/monitor-build.ts @buildArgs --native-only
        if ($LASTEXITCODE -ne 0) { throw 'Native library build failed' }
        $library = "$app\.tmp\monitor-native.dll"
        Sign-ReleaseFile $library
        $buildArgs += @('--signed-native', (Get-FileHash -LiteralPath $library -Algorithm SHA256).Hash.ToLowerInvariant())
    }
    & bun scripts/monitor-build.ts @buildArgs
    if ($LASTEXITCODE -ne 0) { throw 'Worker build failed' }
    Move-Item -LiteralPath "$app\.tmp\Rust-THIRD-PARTY.txt" -Destination $payload
    @{ name = 'agentmeter'; productName = 'AgentMeter'; version = $version; main = 'desktop/monitor.cjs'; type = 'module' } |
        ConvertTo-Json | Set-Content -LiteralPath "$app\package.json" -Encoding ASCII
    Copy-Item -LiteralPath "$PSScriptRoot\monitor-install.ps1" $package
    Copy-Item -LiteralPath "$PSScriptRoot\monitor-install.cmd" "$package\Install.cmd"
    if ($sign) {
        foreach ($file in @("$payload\AgentMeter.exe", "$app\.tmp\monitor-runtime.exe", "$package\monitor-install.ps1", "$app\scripts\monitor-isolation.ps1")) {
            Sign-ReleaseFile $file
        }
    }
    $hashes = @{}
    Get-ChildItem -LiteralPath $payload -File -Recurse -Force | ForEach-Object {
        $hashes[$_.FullName.Substring($payload.Length + 1)] = (Get-FileHash -LiteralPath $_.FullName).Hash
    }
    $hashes | ConvertTo-Json | Set-Content -LiteralPath "$package\files.json" -Encoding UTF8
    [IO.Compression.ZipFile]::CreateFromDirectory($package, $stagedArchive, [IO.Compression.CompressionLevel]::Optimal, $false)
    $hash = (Get-FileHash -LiteralPath $stagedArchive -Algorithm SHA256).Hash
    "$hash  $archiveName" | Set-Content -LiteralPath "$stagedArchive.sha256" -Encoding ASCII
    if ($sign) {
        # Sign the final ZIP's digest and filename together, including the installer and manifest in the digest.
        $content = [Security.Cryptography.Pkcs.ContentInfo]::new([IO.File]::ReadAllBytes("$stagedArchive.sha256"))
        $cms = [Security.Cryptography.Pkcs.SignedCms]::new($content)
        $signer = [Security.Cryptography.Pkcs.CmsSigner]::new($certificate)
        $signer.DigestAlgorithm = [Security.Cryptography.Oid]::new('2.16.840.1.101.3.4.2.1')
        $cms.ComputeSignature($signer, $true)
        [IO.File]::WriteAllBytes("$stagedArchive.sha256.p7m", $cms.Encode())
        & "$PSScriptRoot\monitor-verify-release.ps1" -Archive $stagedArchive -TrustedCertificateSha256 $SigningCertificateSha256 | Out-Null
    }
    # Move the ZIP last. File.Move refuses to replace a concurrent publisher's files.
    [IO.File]::Move("$stagedArchive.sha256", "$archive.sha256")
    $signaturePublished = $false
    try {
        if ($sign) {
            [IO.File]::Move("$stagedArchive.sha256.p7m", "$archive.sha256.p7m")
            $signaturePublished = $true
        }
        [IO.File]::Move($stagedArchive, $archive)
    } catch {
        if ($signaturePublished) { [IO.File]::Delete("$archive.sha256.p7m") }
        [IO.File]::Delete("$archive.sha256")
        throw
    }
    Write-Output $archive
} finally {
    Pop-Location
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
}
