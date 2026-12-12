[CmdletBinding()]
param(
    [string]$InstallRoot = (Join-Path $env:LOCALAPPDATA 'Programs\OmpSeeMonitor'),
    [string]$ShortcutDirectory = [Environment]::GetFolderPath('DesktopDirectory')
)
$ErrorActionPreference = 'Stop'
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1"
$payload = Join-Path $PSScriptRoot 'payload'
$files = Get-Content -LiteralPath "$PSScriptRoot\files.json" -Raw -Encoding UTF8 | ConvertFrom-Json
$current = Join-Path $InstallRoot 'current'
$previous = Join-Path $InstallRoot 'previous'
$stage = Join-Path $InstallRoot ('stage-' + [guid]::NewGuid())
$marker = '.omp-see-install'
$upgrade = Test-Path -LiteralPath $current
if ($upgrade -and !(Test-Path -LiteralPath "$current\$marker" -PathType Leaf)) {
    throw "安装目录已被其他文件占用，请检查 $current"
}
if (Test-Path -LiteralPath $previous) { throw "发现未清理的旧版，请先检查 $previous" }
if ($upgrade -and (Get-Process -Name OmpSeeMonitor -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq "$current\OmpSeeMonitor.exe" })) {
    throw '请先从系统托盘退出本地用量监控，再重新安装。'
}
if (!$files.'OmpSeeMonitor.exe' -or !$files.'resources\app\.tmp\monitor-worker.exe') {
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
    Set-Content -LiteralPath "$stage\$marker" -Value 'OmpSeeMonitor'
    if ($upgrade) { [IO.Directory]::Move($current, $previous) }
    $activated = $false
    try {
        [IO.Directory]::Move($stage, $current)
        $activated = $true
        $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $ShortcutDirectory '本地用量监控.lnk'))
        $shortcut.TargetPath = Join-Path $current 'OmpSeeMonitor.exe'
        $shortcut.WorkingDirectory = $InstallRoot
        $shortcut.Arguments = ''
        $shortcut.Save()
    } catch {
        if ($activated) { [IO.Directory]::Move($current, $stage) }
        if ($upgrade) { [IO.Directory]::Move($previous, $current) }
        throw
    }
    if ($upgrade) { Remove-Item -LiteralPath $previous -Recurse -Force }
    Write-Host '安装成功。请双击桌面的“本地用量监控”启动。'
} finally {
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
}
