[CmdletBinding()]
param([string]$TrustedCertificateSha256, [switch]$LocalUnsigned,
    [switch]$HostedWindows,
    [ValidatePattern('\A[a-zA-Z0-9_-]{1,48}\z')][string]$BuildLabel)
$ErrorActionPreference = 'Stop'
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1"
Import-Module "$PSHOME\Modules\CimCmdlets\CimCmdlets.psd1"
Add-Type -AssemblyName System.IO.Compression.FileSystem
$project = Split-Path $PSScriptRoot
$version = (Get-Content "$project\package.json" -Raw | ConvertFrom-Json).version
if ($version -isnot [string] -or $version -notmatch '\A[0-9]+\.[0-9]+\.[0-9]+([-+][a-zA-Z0-9.+-]+)?\z') { throw 'Invalid release version' }
$suffix = if ($LocalUnsigned) { '-unsigned' } else { '' }
$release = "$project\.tmp\release"
if ($BuildLabel) { $release = Join-Path $release $BuildLabel }
[void]$PSBoundParameters.Remove('BuildLabel')
[void]$PSBoundParameters.Remove('HostedWindows')
if ($HostedWindows -and (!$LocalUnsigned -or $env:GITHUB_ACTIONS -ne 'true' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:GITHUB_EVENT_NAME -ne 'workflow_dispatch' -or $env:GITHUB_REPOSITORY -ne 'kindness314/AgentMeter' -or
    $env:GITHUB_WORKFLOW_REF -ne 'kindness314/AgentMeter/.github/workflows/monitor-provenance.yml@refs/heads/main' -or
    $env:GITHUB_REF -ne 'refs/heads/main')) { throw 'Disposable GitHub Windows runner required' }
$zip = Join-Path $release "AgentMeter-$version-win-x64$suffix.zip"
& "$PSScriptRoot\monitor-verify-release.ps1" -Archive $zip @PSBoundParameters
$root = Join-Path $project ('.tmp\release-check-' + [guid]::NewGuid())
$target = "$root\install"
$data = "$root\data"
$inputDir = "$root\.pi\agent\sessions"
$exe = "$target\current\AgentMeter.exe"
$bun = (Get-Command bun.exe).Source
function Install-LocalPackage {
    & "$root\package\monitor-install.ps1" -InstallRoot $target -ShortcutDirectory "$root\Desktop"
}
function Test-Launch([int] $expected) {
    $options = New-Object System.Diagnostics.ProcessStartInfo
    $options.FileName = $exe
    $options.Arguments = "--user-data-dir=`"$data`" --host-resolver-rules=`"MAP * ~NOTFOUND`""
    $options.WorkingDirectory = $root
    $options.UseShellExecute = $false
    [void]$options.EnvironmentVariables.Remove('NODE_OPTIONS')
    [void]$options.EnvironmentVariables.Remove('OMP_SEE_BOTHEART_TOKEN')
    [void]$options.EnvironmentVariables.Remove('OMP_SEE_BOTHEART_PORT')
    if ($HostedWindows) { [void]$options.EnvironmentVariables.Remove('OMP_SEE_TEST_SECONDARY') }
    else { $options.EnvironmentVariables['OMP_SEE_TEST_SECONDARY'] = '1' }
    foreach ($name in @('APPDATA','LOCALAPPDATA','USERPROFILE','HOME','PATH','TEMP','TMP')) { $options.EnvironmentVariables[$name] = $root }
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $p = [Diagnostics.Process]::Start($options)
    try {
        do {
            if ($p.HasExited -or $watch.Elapsed.TotalSeconds -gt 20) { throw 'Packaged startup failed' }
            Start-Sleep -Milliseconds 100
            $p.Refresh()
        } until ($p.MainWindowHandle -ne 0)
        $startup = $watch.ElapsedMilliseconds
        # The startup screen precedes the collector. Even an existing history.db can belong to the last run.
        do {
            if ($p.HasExited -or $watch.Elapsed.TotalSeconds -gt 20) { throw 'Packaged HUD did not start' }
            Start-Sleep -Milliseconds 100
            $p.Refresh()
            $native = $p.Modules | Where-Object { $_.ModuleName -eq '@hicccc77+electron-liquid-glass.node' }
        } until ($native -and (Test-Path "$data\history\history.db"))
        $worker = Get-CimInstance Win32_Process -Filter "ParentProcessId=$($p.Id) AND Name='monitor-runtime.exe'"
        if (@($worker).Count -ne 1) { throw 'Expected a single owned worker' }
        $process = Get-Process -Id $worker.ProcessId
        $cipher = $process.Modules | Where-Object { $_.ModuleName -eq 'e_sqlcipher.dll' }
        if (!$cipher -or $cipher.FileName -ne "$target\current\resources\app\.tmp\e_sqlcipher.dll") { throw 'Packaged SQLCipher did not load locally' }
        if (!$native.FileName.StartsWith("$target\current\resources\app\node_modules\")) { throw 'Packaged native glass did not load locally' }
        $cpu = $process.CPU
        $process.WaitForExit(1000) | Out-Null
        $process.Refresh()
        Write-Output "Window visible ${startup}ms. Worker idle sample 1s, CPU $([math]::Round(($process.CPU-$cpu)*1000))ms, working set $([math]::Round($process.WorkingSet64/1MB,1)) MiB"
        & $bun "$PSScriptRoot\monitor-check-history.ts" "$data\history\history.db" $expected
        if ($LASTEXITCODE -ne 0) { throw 'Unexpected persisted counts' }
        # A restored history may need no parser. Check the loaded module after the fixture has been consumed.
        if (Test-Path -LiteralPath "$inputDir\session.jsonl") {
            $process.Refresh()
            $collector = $process.Modules | Where-Object { $_.ModuleName -eq 'monitor-native.dll' }
            if (!$collector -or $collector.FileName -ne "$target\current\resources\app\.tmp\monitor-native.dll") { throw 'Packaged native collector did not load locally' }
        }
        $backups = "$data\history\backups"
        do {
            if ($p.HasExited -or $watch.Elapsed.TotalSeconds -gt 25) { throw 'Packaged encrypted backup unavailable' }
            Start-Sleep -Milliseconds 100
            $auto = Get-ChildItem -LiteralPath $backups -Directory -Filter 'auto-*' -ErrorAction SilentlyContinue | Select-Object -First 1
        } until ($auto)
        $metadata = Get-Content -LiteralPath "$($auto.FullName)\manifest.json" -Raw | ConvertFrom-Json
        if ($metadata.format -ne 2 -or !$metadata.envelope -or $metadata.count -ne 2) { throw 'Unexpected encrypted backup metadata' }
    } finally {
        $children = Get-Process -Name AgentMeter -ErrorAction SilentlyContinue | Where-Object { $_.Id -ne $p.Id -and $_.Path -eq $exe }
        if (!$p.HasExited) { $p.Kill(); $p.WaitForExit() }
        $p.Dispose()
        if ($process) {
            if (!$process.WaitForExit(5000)) { throw 'Worker did not stop on EOF' }
            $process.Dispose()
        }
        foreach ($child in $children) {
            if (!$child.WaitForExit(10000)) { throw 'Electron child did not exit' }
            $child.Dispose()
        }
    }
}
try {
    foreach ($folder in @('Desktop', 'Documents', 'Downloads')) { [void][IO.Directory]::CreateDirectory((Join-Path $root $folder)) }
    [void][IO.Directory]::CreateDirectory($inputDir)
    [void][IO.Directory]::CreateDirectory($data)
    [IO.Compression.ZipFile]::ExtractToDirectory($zip, "$root\package")
    $notices = [IO.File]::ReadAllText("$root\package\payload\Rust-THIRD-PARTY.txt")
    $manifest = [IO.File]::ReadAllText("$root\package\files.json") | ConvertFrom-Json
    if ($manifest.'Rust-THIRD-PARTY.txt' -ne (Get-FileHash -LiteralPath "$root\package\payload\Rust-THIRD-PARTY.txt").Hash) {
        throw 'Native license notices missing from installation manifest'
    }
    foreach ($credit in @('ruzstd@','Moritz Borcherding','libloading@','provided that the above copyright notice','LICENSE-UNICODE')) {
        if (!$notices.Contains($credit)) { throw "Missing third-party credit $credit" }
    }
    $nativeBytes = [IO.File]::ReadAllBytes("$root\package\payload\resources\app\.tmp\monitor-native.dll")
    $nativeText = [Text.Encoding]::UTF8.GetString($nativeBytes)
    if ($nativeText.Contains($project) -or $nativeText -match '(?i)[a-z]:[\\/][^\x00-\x1f]{1,512}\.(rs|pdb)\b') {
        throw 'Native library contains a local build path'
    }
    if (!$LocalUnsigned) {
        $app = "$root\package\payload\resources\app"
        foreach ($file in @("$root\package\payload\AgentMeter.exe", "$app\.tmp\monitor-runtime.exe", "$app\.tmp\monitor-native.dll", "$root\package\monitor-install.ps1", "$app\scripts\monitor-isolation.ps1")) {
            & "$PSScriptRoot\monitor-verify-timestamp.ps1" -File $file -CertificateSha256 $TrustedCertificateSha256
        }
    }
    Install-LocalPackage
    $sample = @'
{"type":"session","id":"release-test","timestamp":"2026-01-01T00:00:00Z"}
{"type":"message","id":"u","timestamp":"2026-01-01T00:01:00Z","message":{"role":"assistant","usage":{"input":10,"output":7}}}
'@
    [IO.File]::WriteAllText("$inputDir\session.jsonl", $sample + "`n")
    [void][IO.Directory]::CreateDirectory("$data\history")
    [IO.File]::WriteAllText("$data\history\desktop.json", '{"hud":true,"hudPosition":{"x":0.5,"y":0.5}}')
    Test-Launch 17
    Remove-Item -LiteralPath "$inputDir\session.jsonl"
    Install-LocalPackage
    Test-Launch 17
    Write-Output 'Packaged binary creates an encrypted backup without developer tools on PATH and retains history on reinstall.'
} finally {
    $cleanup = [Diagnostics.Stopwatch]::StartNew()
    while (Test-Path -LiteralPath $root) {
        try {
            if (Test-Path -LiteralPath "$root\AppData") {
                Get-ChildItem -LiteralPath $root -Force | Where-Object { $_.Name -notin @('AppData','Desktop','Documents','Downloads') } | Remove-Item -Recurse -Force
            } else { Remove-Item -LiteralPath $root -Recurse -Force }
            break
        } catch {
            $code = $_.Exception.GetBaseException().HResult -band 0xffff
            if ($code -notin @(32,33) -or $cleanup.ElapsedMilliseconds -ge 3000) { throw }
            Start-Sleep -Milliseconds 100
        }
    }
}
