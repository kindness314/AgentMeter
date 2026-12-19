[CmdletBinding()]
param([string]$Package)
$ErrorActionPreference = 'Stop'
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1"
Add-Type -AssemblyName System.IO.Compression.FileSystem
$root = Join-Path (Split-Path $PSScriptRoot) '.tmp'
[void][IO.Directory]::CreateDirectory($root)
$target = Join-Path $root 'e_sqlcipher.dll'
$dllHash = '895C0F5203352446F159D7780021B69B280DEC6347C434C7A643AD6B7D0D883B'
if (Test-Path -LiteralPath $target) {
    if ((Get-FileHash -LiteralPath $target).Hash -ne $dllHash) { throw 'Unexpected SQLCipher DLL' }
    return
}
$temp = Join-Path $root ([guid]::NewGuid().ToString())
try {
    if (!$Package) {
        $Package = "$temp.nupkg"
        Invoke-WebRequest -UseBasicParsing -Uri 'https://api.nuget.org/v3-flatcontainer/sqlitepclraw.lib.e_sqlcipher/2.1.11/sqlitepclraw.lib.e_sqlcipher.2.1.11.nupkg' -OutFile $Package
    }
    if ((Get-FileHash -LiteralPath $Package).Hash -ne '461EF5DD142784B44B22662F853DD5DE7A2D28E9C98E0165F26733D81A355696') { throw 'Invalid SQLCipher package digest' }
    $zip = [IO.Compression.ZipFile]::OpenRead((Resolve-Path -LiteralPath $Package).Path)
    try { [IO.Compression.ZipFileExtensions]::ExtractToFile($zip.GetEntry('runtimes/win-x64/native/e_sqlcipher.dll'), $temp) }
    finally { $zip.Dispose() }
    if ((Get-FileHash -LiteralPath $temp).Hash -ne $dllHash) { throw 'Invalid SQLCipher DLL digest' }
    [IO.File]::Move($temp,$target)
} finally {
    [IO.File]::Delete($temp)
    [IO.File]::Delete("$temp.nupkg")
}
