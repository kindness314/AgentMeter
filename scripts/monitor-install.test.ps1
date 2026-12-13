$ErrorActionPreference = 'Stop'
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1"
$root = Join-Path (Split-Path $PSScriptRoot) ('.tmp\monitor install ' + [guid]::NewGuid())
$payload = Join-Path $root 'payload'
$target = Join-Path $root 'Local\Programs\OmpSeeMonitor'
$desktop = Join-Path $root 'Desktop'
$history = Join-Path $root 'Roaming\omp-see-monitor\history\history.db'
$installer = Join-Path $root 'monitor-install.ps1'
$exe = Join-Path $target 'current\OmpSeeMonitor.exe'
function Install-Fixture {
    & $installer -InstallRoot $target -ShortcutDirectory $desktop
}
function Publish-Fixture($version) {
    Set-Content -LiteralPath "$payload\OmpSeeMonitor.exe" -Value $version
    $hashes = @{}
    Get-ChildItem -LiteralPath $payload -Recurse -File | ForEach-Object {
        $hashes[$_.FullName.Substring($payload.Length + 1)] = (Get-FileHash -LiteralPath $_.FullName).Hash
    }
    $hashes | ConvertTo-Json | Set-Content -LiteralPath "$root\files.json" -Encoding UTF8
}
try {
    foreach ($dir in @($desktop, (Split-Path $history), "$payload\resources\app\.tmp")) {
        [void][IO.Directory]::CreateDirectory($dir)
    }
    Copy-Item "$PSScriptRoot\monitor-install.ps1" $installer
    Set-Content "$payload\resources\app\.tmp\monitor-worker.exe" 'synthetic'
    Set-Content "$payload\obsolete.dll" 'v1'
    Publish-Fixture 'v1'
    Install-Fixture
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut("$desktop\本地用量监控.lnk")
    if ($link.TargetPath -ne $exe -or (Get-Content $exe) -ne 'v1') { throw 'Broken installation' }
    Set-Content $history 'synthetic history'
    Remove-Item "$payload\obsolete.dll"
    Publish-Fixture 'v2'
    Set-Content "$payload\OmpSeeMonitor.exe" 'corrupt'
    $rejected = $false
    try { Install-Fixture } catch { $rejected = $true }
    if (!$rejected -or (Get-Content $exe) -ne 'v1') { throw 'Corrupt upgrade replaced working version' }
    Publish-Fixture 'v2'
    $rejected = $false
    try { & $installer -InstallRoot $target -ShortcutDirectory "$root\missing" } catch { $rejected = $true }
    if (!$rejected -or (Get-Content $exe) -ne 'v1') { throw 'Shortcut failure did not restore previous version' }
    # A closing process can still hold a child file without FILE_SHARE_DELETE.
    $handle = [IO.File]::OpenRead($exe)
    $release = [PowerShell]::Create()
    try {
        [void]$release.AddScript('param($file) Start-Sleep -Milliseconds 500; $file.Dispose()').AddArgument($handle)
        $pending = $release.BeginInvoke()
        Install-Fixture
        $release.EndInvoke($pending)
    } finally {
        $handle.Dispose()
        $release.Dispose()
    }
    if ((Get-Content $exe) -ne 'v2' -or (Test-Path "$target\current\obsolete.dll")) { throw 'Upgrade failed' }
    if ((Get-Content $history) -ne 'synthetic history') { throw 'History changed' }
    Write-Output 'Sandbox installation, shortcut, rejected upgrade and history retention passed.'
} finally {
    Remove-Item -LiteralPath $root -Recurse -Force
}
