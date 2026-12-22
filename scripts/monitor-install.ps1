[CmdletBinding()]
param(
    [string]$InstallRoot = (Join-Path $env:LOCALAPPDATA 'Programs\AgentMeter'),
    [string]$ShortcutDirectory = [Environment]::GetFolderPath('DesktopDirectory')
)
$ErrorActionPreference = 'Stop'
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1"
$payload = Join-Path $PSScriptRoot 'payload'
# Keep the original on-disk ownership marker across product renames.
$marker = '.omp-see-install'
if (!$PSBoundParameters.ContainsKey('InstallRoot') -and !(Test-Path -LiteralPath $InstallRoot)) {
    $legacy = Join-Path $env:LOCALAPPDATA 'Programs\OmpSeeMonitor'
    if ((Test-Path -LiteralPath "$legacy\current\$marker") -or (Test-Path -LiteralPath "$legacy\previous\$marker")) {
        if ([IO.File]::GetAttributes($legacy) -band [IO.FileAttributes]::ReparsePoint) { throw '旧版安装目录是链接，请检查安装位置。' }
        $InstallRoot = $legacy
    }
}
$current = Join-Path $InstallRoot 'current'
$previous = Join-Path $InstallRoot 'previous'
$stage = Join-Path $InstallRoot ('stage-' + [guid]::NewGuid())
function Assert-InstallDirectory([string]$Directory) {
    $stamp = Join-Path $Directory $marker
    if (!(Test-Path -LiteralPath $Directory -PathType Container) -or
        ([IO.File]::GetAttributes($Directory) -band [IO.FileAttributes]::ReparsePoint) -or
        !(Test-Path -LiteralPath $stamp -PathType Leaf) -or
        ([IO.File]::GetAttributes($stamp) -band [IO.FileAttributes]::ReparsePoint) -or
        [IO.File]::ReadAllText($stamp).TrimEnd("`r`n".ToCharArray()) -cne 'OmpSeeMonitor') {
        throw "安装目录已被其他文件占用，请检查 $Directory"
    }
}
function Test-CollectorFiles([string]$Directory) {
    if (!(Test-Path -LiteralPath "$Directory\AgentMeter.exe" -PathType Leaf) -and
        !(Test-Path -LiteralPath "$Directory\OmpSeeMonitor.exe" -PathType Leaf)) { return $false }
    $bin = "$Directory\resources\app\.tmp"
    if (!(Test-Path -LiteralPath "$bin\monitor-runtime.exe" -PathType Leaf)) {
        return (Test-Path -LiteralPath "$bin\monitor-worker.exe" -PathType Leaf)
    }
    foreach ($file in @('monitor-worker.js','monitor-worker.js.sha256','monitor-native.dll','e_sqlcipher.dll')) {
        if (!(Test-Path -LiteralPath "$bin\$file" -PathType Leaf)) { return $false }
    }
    return [IO.File]::ReadAllText("$bin\monitor-worker.js.sha256") -ceq (Get-FileHash -LiteralPath "$bin\monitor-worker.js").Hash.ToLowerInvariant()
}
function Remove-InstallContents([string]$Directory) {
    foreach ($item in (Get-ChildItem -LiteralPath $Directory -Force)) {
        if ($Directory -eq $previous -and $item.Name -eq $marker) { continue }
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "旧版目录包含链接，请检查 $($item.FullName)" }
        if ($item.PSIsContainer) {
            Remove-InstallContents $item.FullName
            [IO.Directory]::Delete($item.FullName)
        } else {
            Remove-Item -LiteralPath $item.FullName -Force
        }
    }
}
function Remove-PreviousInstall {
    Assert-InstallDirectory $previous
    # Keep ownership verifiable if a locked file interrupts cleanup.
    Remove-InstallContents $previous
    Remove-Item -LiteralPath "$previous\$marker" -Force
    try { [IO.Directory]::Delete($previous) } catch {
        if ([IO.Directory]::Exists($previous)) { Set-Content -LiteralPath "$previous\$marker" -Value 'OmpSeeMonitor' }
        throw
    }
}
function Move-InstallDirectory([string]$Source, [string]$Destination) {
    # A recently closed Windows process may still hold an image or file mapping.
    $watch = [Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        try {
            [IO.Directory]::Move($Source, $Destination)
            return
        } catch {
            $code = $_.Exception.GetBaseException().HResult -band 0xffff
            if ($code -notin @(5, 32, 33) -or $watch.ElapsedMilliseconds -ge 3000 -or
                ![IO.Directory]::Exists($Source) -or [IO.Directory]::Exists($Destination)) { throw }
            Start-Sleep -Milliseconds 100
        }
    }
}
$upgrade = Test-Path -LiteralPath $current
if ($upgrade) { Assert-InstallDirectory $current }
$pendingCleanup = Test-Path -LiteralPath $previous
if ($pendingCleanup) {
    Assert-InstallDirectory $previous
    if (!$upgrade) {
        Move-InstallDirectory $previous $current
        $upgrade = $true
        $pendingCleanup = $false
    }
}
$exe = Join-Path $current 'AgentMeter.exe'
$legacyExe = Join-Path $current 'OmpSeeMonitor.exe'
if ($upgrade -and (Get-Process -Name AgentMeter,OmpSeeMonitor -ErrorAction SilentlyContinue | Where-Object { $_.Path -in @($exe, $legacyExe) })) {
    throw '请先从系统托盘退出 AgentMeter，再重新安装。'
}
$shell = New-Object -ComObject WScript.Shell
$link = Join-Path $ShortcutDirectory 'AgentMeter.lnk'
$oldLink = Join-Path $ShortcutDirectory '本地用量监控.lnk'
if ((Test-Path -LiteralPath $link) -and (!$upgrade -or
    ([IO.File]::GetAttributes($link) -band [IO.FileAttributes]::ReparsePoint) -or
    $shell.CreateShortcut($link).TargetPath -notin @($exe, $legacyExe))) {
    throw 'AgentMeter 快捷方式已被其他程序使用，请先改名。'
}
$replaceOldLink = $upgrade -and (Test-Path -LiteralPath $oldLink -PathType Leaf) -and
    !([IO.File]::GetAttributes($oldLink) -band [IO.FileAttributes]::ReparsePoint) -and
    (New-Object -ComObject Shell.Application).NameSpace($ShortcutDirectory).ParseName('本地用量监控.lnk').GetLink.Path -eq $legacyExe
$files = Get-Content -LiteralPath "$PSScriptRoot\files.json" -Raw -Encoding UTF8 | ConvertFrom-Json
if (!$files.'AgentMeter.exe' -or !$files.'resources\app\.tmp\monitor-runtime.exe' -or !$files.'resources\app\.tmp\e_sqlcipher.dll' -or
    !$files.'resources\app\.tmp\monitor-native.dll' -or !$files.'resources\app\.tmp\monitor-worker.js' -or !$files.'resources\app\.tmp\monitor-worker.js.sha256') {
    throw '安装清单不完整，请重新解压安装包。'
}
[void][IO.Directory]::CreateDirectory($stage)
try {
    foreach ($entry in $files.PSObject.Properties) {
        $name = $entry.Name
        if ($name -match '[:/]|^\\|(^|\\)\.\.(\\|$)') { throw '安装清单路径错误。' }
        $dest = Join-Path $stage $name
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dest))
        [IO.File]::Copy((Join-Path $payload $name), $dest)
        if ((Get-FileHash -LiteralPath $dest).Hash -ne $entry.Value) { throw "安装文件校验失败 $name" }
    }
    $expected = [IO.File]::ReadAllText("$stage\resources\app\.tmp\monitor-worker.js.sha256")
    if ($expected -cne $files.'resources\app\.tmp\monitor-worker.js'.ToLowerInvariant()) { throw 'Worker digest mismatch' }
    Set-Content -LiteralPath "$stage\$marker" -Value 'OmpSeeMonitor'
    if ($pendingCleanup) {
        if (Test-CollectorFiles $current) {
            Remove-PreviousInstall
        } else {
            if (!(Test-CollectorFiles $previous)) { throw "两个版本均不完整，已保留原文件，请检查 $InstallRoot" }
            # Leave the damaged directory intact. If interrupted here, the next run restores previous.
            $damaged = Join-Path $InstallRoot ('incomplete-' + [guid]::NewGuid())
            Move-InstallDirectory $current $damaged
            Write-Warning "已保留不完整的版本 $damaged"
            Move-InstallDirectory $previous $current
        }
    }
    if ($upgrade) { Move-InstallDirectory $current $previous }
    $activated = $false
    try {
        Move-InstallDirectory $stage $current
        $activated = $true
        $shortcut = $shell.CreateShortcut($link)
        $shortcut.TargetPath = $exe
        $shortcut.WorkingDirectory = $InstallRoot
        $shortcut.Arguments = ''
        $shortcut.Save()
    } catch {
        if ($activated) { Move-InstallDirectory $current $stage }
        if ($upgrade) { Move-InstallDirectory $previous $current }
        throw
    }
    if ($upgrade) {
        try { Remove-PreviousInstall } catch {
            Write-Warning "新版已安装，旧版暂时无法清理。请关闭占用文件的程序后重新安装以重试清理。$($_.Exception.Message)"
        }
    }
    if ($replaceOldLink) { Remove-Item -LiteralPath $oldLink -ErrorAction Continue }
    Write-Host '安装成功。请双击桌面的 AgentMeter 启动。'
} finally {
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
}
