$ErrorActionPreference = 'Stop'
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1"
Import-Module "$PSHOME\Modules\CimCmdlets\CimCmdlets.psd1"
Add-Type -AssemblyName System.IO.Compression.FileSystem
$project = Split-Path $PSScriptRoot
$version = (Get-Content "$project\package.json" -Raw | ConvertFrom-Json).version
$zip = "$project\.tmp\release\AgentMeter-$version-win-x64.zip"
if ((Get-FileHash $zip).Hash -ne ((Get-Content "$zip.sha256" -Raw) -split ' ')[0]) { throw 'Archive hash mismatch' }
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
    $options.Arguments = "--user-data-dir=`"$data`""
    $options.WorkingDirectory = $target
    $options.UseShellExecute = $false
    [void]$options.EnvironmentVariables.Remove('NODE_OPTIONS')
    [void]$options.EnvironmentVariables.Remove('OMP_SEE_BOTHEART_TOKEN')
    [void]$options.EnvironmentVariables.Remove('OMP_SEE_BOTHEART_PORT')
    $options.EnvironmentVariables['OMP_SEE_TEST_SECONDARY'] = '1'
    foreach ($name in @('APPDATA','LOCALAPPDATA','USERPROFILE','HOME','PATH','TEMP','TMP')) { $options.EnvironmentVariables[$name] = $root }
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $p = [Diagnostics.Process]::Start($options)
    try {
        do {
            if ($p.HasExited -or $watch.Elapsed.TotalSeconds -gt 20) { throw 'Packaged startup failed' }
            Start-Sleep -Milliseconds 100
            $p.Refresh()
        } until ($p.MainWindowHandle -ne 0 -and (Test-Path "$data\history\history.db"))
        $startup = $watch.ElapsedMilliseconds
        $worker = Get-CimInstance Win32_Process -Filter "ParentProcessId=$($p.Id) AND Name='monitor-worker.exe'"
        if (@($worker).Count -ne 1) { throw 'Expected a single owned worker' }
        $process = Get-Process -Id $worker.ProcessId
        $native = $p.Modules | Where-Object { $_.ModuleName -eq '@hicccc77+electron-liquid-glass.node' }
        if (!$native -or !$native.FileName.StartsWith("$target\current\resources\app\node_modules\")) { throw 'Packaged native glass did not load locally' }
        $cpu = $process.CPU
        $process.WaitForExit(1000) | Out-Null
        $process.Refresh()
        Write-Output "Window visible ${startup}ms. Worker idle sample 1s, CPU $([math]::Round(($process.CPU-$cpu)*1000))ms, working set $([math]::Round($process.WorkingSet64/1MB,1)) MiB"
        & $bun "$PSScriptRoot\monitor-check-history.ts" "$data\history\history.db" $expected
        if ($LASTEXITCODE -ne 0) { throw 'Unexpected persisted counts' }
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
    Write-Output 'Packaged binary starts without developer tools on PATH and retains history on reinstall.'
} finally {
    if (Test-Path -LiteralPath "$root\AppData") {
        Get-ChildItem -LiteralPath $root -Force | Where-Object { $_.Name -notin @('AppData','Desktop','Documents','Downloads') } | Remove-Item -Recurse -Force
    } elseif (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
