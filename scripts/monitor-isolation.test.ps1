[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$project = Split-Path $PSScriptRoot
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1"
$root = Join-Path $project ('.tmp\collector-check-' + [guid]::NewGuid())
$csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$previous = @{}
try {
    foreach ($folder in @('Desktop','Documents','Downloads')) { [void][IO.Directory]::CreateDirectory((Join-Path $root $folder)) }
    foreach ($key in @('TEMP','TMP','USERPROFILE','HOME','LOCALAPPDATA','APPDATA')) {
        $previous[$key] = [Environment]::GetEnvironmentVariable($key)
        [Environment]::SetEnvironmentVariable($key,$root)
    }
    Copy-Item -LiteralPath "$project\.tmp\e_sqlcipher.dll" $root
    & bun build "$project\src\monitor\worker.ts" --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --outfile "$root\monitor-worker.exe"
    if ($LASTEXITCODE) { throw 'Worker compilation failed' }
    & $csc /nologo /noconfig /debug:pdbonly /target:exe /platform:x64 /main:PipeCheck /out:"$root\PipeCheck.exe" /reference:System.dll,System.Core.dll,System.ServiceProcess.dll,System.Windows.Forms.dll,System.Web.Extensions.dll "$PSScriptRoot\monitor-isolation.cs" "$PSScriptRoot\monitor-isolation.test.cs"
    if ($LASTEXITCODE) { throw 'Pipe test compilation failed' }
    & "$root\PipeCheck.exe"
    if ($LASTEXITCODE) { throw 'Pipe integration failed' }
    & bun "$PSScriptRoot\monitor-check-history.ts" "$root\data\history.db" 17
    if ($LASTEXITCODE) { throw 'Background history verification failed' }
} finally {
    foreach ($key in $previous.Keys) { [Environment]::SetEnvironmentVariable($key,$previous[$key]) }
    if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
