param([string]$Desktop = [Environment]::GetFolderPath('DesktopDirectory'))
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$exe = Join-Path $root 'node_modules\electron\dist\electron.exe'
$entry = Join-Path $root 'desktop\monitor.cjs'
foreach ($file in @($exe, $entry, "$root\.tmp\monitor-runtime.exe", "$root\.tmp\monitor-native.dll", "$root\.tmp\monitor-worker.js", "$root\.tmp\monitor-worker.js.sha256", "$root\web\monitor.html", "$root\web\monitor.js")) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing $file" }
}
$link = Join-Path $Desktop 'AgentMeter.lnk'
$shell = New-Object -ComObject WScript.Shell
$arguments = '"' + $entry + '"'
if (!(Test-Path -LiteralPath $link)) {
    $shortcut = $shell.CreateShortcut($link)
    $shortcut.TargetPath = $exe
    $shortcut.Arguments = $arguments
    $shortcut.WorkingDirectory = $root
    $shortcut.Description = '启动 AgentMeter'
    $shortcut.IconLocation = "$exe,0"
    $shortcut.Save()
}
$current = $shell.CreateShortcut($link)
if ($current.TargetPath -ne $exe -or $current.Arguments -ne $arguments -or $current.WorkingDirectory -ne $root) {
    throw 'Shortcut differs from local configuration. Preserved existing shortcut.'
}
