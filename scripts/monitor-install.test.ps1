$ErrorActionPreference = 'Stop'
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1"
$root = Join-Path (Split-Path $PSScriptRoot) ('.tmp\desktop-monitor-install-' + [guid]::NewGuid())
$payload = Join-Path $root 'payload'
$target = Join-Path $root 'Local\Programs\AgentMeter'
$desktop = Join-Path $root 'Desktop'
$history = Join-Path $root 'Roaming\omp-see-monitor\history\history.db'
$installer = Join-Path $root 'monitor-install.ps1'
$exe = Join-Path $target 'current\AgentMeter.exe'
function Install-Fixture {
    & $installer -InstallRoot $target -ShortcutDirectory $desktop
}
function Publish-Fixture($version) {
    Set-Content -LiteralPath "$payload\AgentMeter.exe" -Value $version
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
    Set-Content "$payload\resources\app\.tmp\monitor-runtime.exe" 'synthetic'
    $worker = "$payload\resources\app\.tmp\monitor-worker.js"
    Set-Content $worker 'synthetic worker'
    [IO.File]::WriteAllText("$worker.sha256", (Get-FileHash $worker).Hash.ToLowerInvariant())
    $native = 'resources\app\.tmp\monitor-native.dll'
    Set-Content "$payload\$native" 'native-v1'
    $dll = 'resources\app\.tmp\e_sqlcipher.dll'
    Set-Content "$payload\$dll" 'cipher-v1'
    Set-Content "$payload\obsolete.dll" 'v1'
    Publish-Fixture 'v1'
    Install-Fixture
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut("$desktop\AgentMeter.lnk")
    if ($link.TargetPath -ne $exe -or (Get-Content $exe) -ne 'v1') { throw 'Broken installation' }
    Set-Content $history 'synthetic history'
    Set-Content $worker 'different worker'
    Publish-Fixture 'v2'
    try { Install-Fixture; throw 'Accepted mismatched worker digest' } catch { if ($_.Exception.Message -ne 'Worker digest mismatch') { throw } }
    if ((Get-Content $exe) -ne 'v1') { throw 'Lost working version after worker mismatch' }
    [IO.File]::WriteAllText("$worker.sha256", (Get-FileHash $worker).Hash.ToLowerInvariant())
    Remove-Item "$payload\obsolete.dll"
    Remove-Item "$payload\$dll"
    Publish-Fixture 'v2'
    $rejected = $false
    try { Install-Fixture } catch { $rejected = $_.Exception.Message -like '安装清单不完整*' }
    if (!$rejected -or (Get-Content $exe) -ne 'v1' -or (Get-Content "$target\current\$dll") -ne 'cipher-v1') {
        throw 'Upgrade without SQLCipher did not preserve the working installation'
    }
    Set-Content "$payload\$dll" 'cipher-v2'
    Remove-Item "$payload\$native"
    Publish-Fixture 'v2'
    try { Install-Fixture; throw 'Accepted missing native library' } catch { if ($_.Exception.Message -notlike '安装清单不完整*') { throw } }
    Set-Content "$payload\$native" 'native-v2'
    Publish-Fixture 'v2'
    Set-Content "$payload\$native" 'corrupt'
    try { Install-Fixture; throw 'Accepted corrupt native library' } catch { if ($_.Exception.Message -ne "安装文件校验失败 $native") { throw } }
    if ((Get-Content $exe) -ne 'v1' -or (Get-Content "$target\current\$native") -ne 'native-v1') { throw 'Lost working native library' }
    Set-Content "$payload\$native" 'native-v2'
    Publish-Fixture 'v2'
    Set-Content "$payload\AgentMeter.exe" 'corrupt'
    # Interrupted immediately after moving the working version out of current.
    $previous = Join-Path $target 'previous'
    [IO.Directory]::Move("$target\current", $previous)
    $rejected = $false
    try { Install-Fixture } catch { $rejected = $true }
    if (!$rejected -or (Get-Content $exe) -ne 'v1') { throw 'Corrupt upgrade replaced working version' }
    if (Test-Path $previous) { throw 'Interrupted upgrade was not rolled back' }
    Publish-Fixture 'v2'
    $rejected = $false
    try { & $installer -InstallRoot $target -ShortcutDirectory "$root\missing" } catch { $rejected = $true }
    if (!$rejected -or (Get-Content $exe) -ne 'v1') { throw 'Shortcut failure did not restore previous version' }
    # With both slots occupied, never discard the only bootable copy.
    foreach ($missing in @($native,$dll,'resources\app\.tmp\monitor-worker.js','resources\app\.tmp\monitor-worker.js.sha256','resources\app\.tmp\monitor-runtime.exe')) {
        Copy-Item -LiteralPath "$target\current" -Destination $previous -Force -Recurse
        Remove-Item -LiteralPath "$target\current\$missing"
        $rejected = $false
        try { & $installer -InstallRoot $target -ShortcutDirectory "$root\missing" } catch { $rejected = $true }
        if (!$rejected -or !(Test-Path -LiteralPath "$target\current\$missing") -or (Get-Content $exe) -ne 'v1') {
            throw "Incomplete installation lost the working version after a shortcut failure ($missing)"
        }
    }
    Copy-Item -LiteralPath "$target\current" -Destination $previous -Force -Recurse
    Set-Content "$target\current\resources\app\.tmp\monitor-worker.js" 'wrong worker'
    $rejected = $false
    try { & $installer -InstallRoot $target -ShortcutDirectory "$root\missing" } catch { $rejected = $true }
    if (!$rejected -or (Get-Content "$target\current\resources\app\.tmp\monitor-worker.js") -ne 'synthetic worker') {
        throw 'Digest mismatch left a broken worker after rollback'
    }
    Copy-Item -LiteralPath "$target\current" -Destination $previous -Force -Recurse
    Remove-Item -LiteralPath "$target\current\$native", "$previous\$dll"
    $rejected = $false
    try { Install-Fixture } catch { $rejected = $_.Exception.Message -like '两个版本均不完整*' }
    if (!$rejected -or !(Test-Path "$target\current\$dll") -or !(Test-Path "$previous\$native")) {
        throw 'Two incomplete installations should both be retained for recovery'
    }
    Copy-Item -LiteralPath "$previous\$native" -Destination "$target\current\$native"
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
    if ((Get-Content $exe) -ne 'v2' -or (Get-Content "$target\current\$native") -ne 'native-v2' -or (Test-Path "$target\current\obsolete.dll")) { throw 'Upgrade failed' }
    [void][IO.Directory]::CreateDirectory($previous)
    Set-Content "$previous\keep.txt" 'unrelated'
    [IO.Directory]::Move("$target\current", "$target\saved")
    $rejected = $false
    try { Install-Fixture } catch { $rejected = $true }
    if (!$rejected -or (Test-Path "$target\current") -or (Get-Content "$previous\keep.txt") -ne 'unrelated') {
        throw 'Unmarked directory was mistaken for a recoverable installation'
    }
    [IO.Directory]::Move("$target\saved", "$target\current")
    Set-Content "$previous\.omp-see-install" 'other application'
    $rejected = $false
    try { Install-Fixture } catch { $rejected = $true }
    if (!$rejected -or (Get-Content "$previous\keep.txt") -ne 'unrelated' -or (Get-Content $exe) -ne 'v2') {
        throw 'Unowned previous directory was not protected'
    }
    # A partial cleanup may leave only a locked file and the ownership marker.
    Set-Content "$previous\.omp-see-install" 'OmpSeeMonitor'
    Publish-Fixture 'v3'
    $locked = [IO.File]::OpenRead("$previous\keep.txt")
    try {
        $rejected = $false
        try { Install-Fixture } catch { $rejected = $true }
        if (!$rejected -or (Get-Content $exe) -ne 'v2' -or (Get-Content "$previous\.omp-see-install") -ne 'OmpSeeMonitor') {
            throw 'Failed cleanup lost the active installation or ownership marker'
        }
    } finally { $locked.Dispose() }
    Remove-Item "$desktop\AgentMeter.lnk"
    Install-Fixture
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut("$desktop\AgentMeter.lnk")
    if ((Test-Path $previous) -or (Get-Content $exe) -ne 'v3' -or $link.TargetPath -ne $exe) {
        throw 'Retry failed to install the new version and restore its shortcut'
    }
    if ((Get-Content $history) -ne 'synthetic history') { throw 'History changed' }
    # Upgrade an existing installation without leaving a dead link or clobbering another shortcut.
    $legacy = Join-Path $root 'Local\Programs\OmpSeeMonitor'
    [IO.Directory]::Move($target, $legacy)
    [IO.File]::Move("$legacy\current\AgentMeter.exe", "$legacy\current\OmpSeeMonitor.exe")
    $shell = New-Object -ComObject WScript.Shell
    $oldLink = "$desktop\本地用量监控.lnk"
    # WScript.Shell uses the system code page for shortcut filenames.
    $temporaryLink = "$desktop\legacy.lnk"
    $link = $shell.CreateShortcut($temporaryLink)
    $link.TargetPath = "$legacy\current\OmpSeeMonitor.exe"
    $link.Save()
    [IO.File]::Move($temporaryLink,$oldLink)
    $savedLocal = $env:LOCALAPPDATA
    try {
        $env:LOCALAPPDATA = Join-Path $root 'Local'
        $rejected = $false
        try { & $installer -ShortcutDirectory $desktop } catch { $rejected = $true }
        if (!$rejected -or !(Test-Path "$legacy\current\OmpSeeMonitor.exe") -or !(Test-Path $oldLink)) {
            throw 'Conflicting AgentMeter shortcut was not protected'
        }
        Remove-Item "$desktop\AgentMeter.lnk"
        & $installer -ShortcutDirectory $desktop
        $link = $shell.CreateShortcut("$desktop\AgentMeter.lnk")
        if ($link.TargetPath -ne "$legacy\current\AgentMeter.exe" -or !(Test-Path $link.TargetPath) -or
            (Test-Path $oldLink) -or (Test-Path $target)) { throw 'Legacy upgrade did not switch the shortcut in place' }
        $unrelated = $shell.CreateShortcut($temporaryLink)
        $unrelated.TargetPath = "$root\another.exe"
        $unrelated.Save()
        [IO.File]::Move($temporaryLink,$oldLink)
        & $installer -ShortcutDirectory $desktop
        [IO.File]::Move($oldLink,$temporaryLink)
        if ($shell.CreateShortcut($temporaryLink).TargetPath -ne "$root\another.exe") { throw 'Unrelated link changed' }
    } finally { $env:LOCALAPPDATA = $savedLocal }
    Write-Output 'Sandbox installation, shortcut conflict, rollback, legacy upgrade and history retention passed.'
} finally {
    Remove-Item -LiteralPath $root -Recurse -Force
}
