#Requires -Version 5.1
#Requires -RunAsAdministrator
# Run only from administrator-controlled media after independently authenticating this
# script and all three SHA-256 values. Never elevate the per-user desktop installer.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$OwnerSid,
    [Parameter(Mandatory)][string]$SourceHome,
    [Parameter(Mandatory)][string[]]$Roots,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$WorkerSha256,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$DllSha256,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$HostSha256
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (-not [Environment]::Is64BitProcess -or $PSVersionTable.PSEdition -ne 'Desktop') { throw 'Use Windows PowerShell x64.' }
$name = 'AgentMeterCollector'
$owner = [Security.Principal.SecurityIdentifier]::new($OwnerSid)
if (-not $owner.IsAccountSid() -or $owner.Value -notmatch '^S-1-5-21-\d+-\d+-\d+-\d+$') { throw 'Specify a local or domain user SID.' }
$profile = [Microsoft.Win32.Registry]::GetValue("HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$($owner.Value)", 'ProfileImagePath', $null)
if (-not $profile -or $SourceHome -notmatch '^[A-Za-z]:\\' -or $SourceHome -ne $profile -or [IO.Path]::GetFullPath($SourceHome) -ne $SourceHome) { throw 'The source home must match the selected Windows profile.' }
# Lexical checks only. Elevated installation never enumerates or modifies user trees.
$allowed = @('.omp\agent\sessions','.omp\stats.db','.pi\agent\sessions','.codex\sessions','.codex\archived_sessions',
    '.claude\projects','.claude\transcripts','.gemini\tmp','.cursor\projects','.gemini\antigravity-cli\cache',
    '.dsh\sessions','.local\share\opencode','.gemini\antigravity\conversations','.gemini\antigravity-cli\conversations',
    '.gemini\antigravity-ide\conversations','.gemini\antigravity-acp\conversations')
if (!$Roots.Count) { throw 'Select at least one source.' }
foreach ($source in $Roots) {
    if (!$source.StartsWith($SourceHome + '\',[StringComparison]::OrdinalIgnoreCase) -or [IO.Path]::GetFullPath($source) -ne $source) { throw 'Invalid source root.' }
    $relative = $source.Substring($SourceHome.Length + 1)
    if ($relative -notin $allowed -and $relative -notmatch '\A\.omp\\profiles\\[\w-](?:[\w.-]*[\w-])?\\(agent\\sessions|stats\.db)\z') { throw 'Select a supported session directory or stats database.' }
}
$base = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFiles)
$dest = [IO.Path]::Combine($base,$name)
$data = [IO.Path]::Combine($dest,'data')
$system = [Environment]::SystemDirectory
$sc = [IO.Path]::Combine($system,'sc.exe')
$csc = [IO.Path]::Combine([Environment]::GetFolderPath([Environment+SpecialFolder]::Windows),'Microsoft.NET\Framework64\v4.0.30319\csc.exe')
$utf8 = [Text.UTF8Encoding]::new($false)
function Copy-VerifiedFile([string]$Source,[string]$File,[string]$Expected) {
    $target = [IO.Path]::Combine($dest,$File)
    [IO.File]::Copy($Source,$target,$false)
    if ((Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash -ne $Expected) { throw "Untrusted $File" }
}
function Copy-Collector {
    Copy-VerifiedFile "$PSScriptRoot\..\.tmp\monitor-worker.exe" 'monitor-worker.exe' $WorkerSha256
    Copy-VerifiedFile "$PSScriptRoot\..\.tmp\e_sqlcipher.dll" 'e_sqlcipher.dll' $DllSha256
    Copy-VerifiedFile "$PSScriptRoot\monitor-isolation.cs" 'monitor-isolation.cs' $HostSha256
    $oldTemp = $env:TEMP
    $oldTmp = $env:TMP
    Push-Location -LiteralPath $dest
    try {
        $env:TEMP = $env:TMP = $dest
        & $csc /nologo /noconfig /target:exe /platform:x64 /out:Collector.exe /reference:System.dll,System.Core.dll,System.ServiceProcess.dll,System.Windows.Forms.dll,System.Web.Extensions.dll monitor-isolation.cs
        if ($LASTEXITCODE) { throw 'Collector compilation failed.' }
    } finally {
        $env:TEMP = $oldTemp
        $env:TMP = $oldTmp
        Pop-Location
    }
}
function Invoke-ServiceControl {
    if ($args[0] -eq 'create') {
        # Preserve literal quotes in the SCM image path across PowerShell versions.
        $arguments = 'create {0} binPath= "\"{1}\"" start= disabled obj= "NT SERVICE\{0}"' -f $name,$binary
        $start = [Diagnostics.ProcessStartInfo]::new($sc,$arguments)
        $start.UseShellExecute = $false
        $process = [Diagnostics.Process]::Start($start)
        try {
            $process.WaitForExit()
            if ($process.ExitCode) { throw "Service create failed ($($process.ExitCode))." }
        } finally { $process.Dispose() }
        return
    }
    & $sc @args
    if ($args[0] -eq 'stop' -and $LASTEXITCODE -eq 1062) { return }
    if ($LASTEXITCODE) { throw "Service $($args[0]) failed ($LASTEXITCODE)." }
    if ($args[0] -eq 'delete') {
        # Deletion is asynchronous. Keep binaries in place unless SCM confirms removal.
        for ($attempt = 0; $attempt -lt 30; $attempt++) {
            & $sc query $name | Out-Null
            if ($LASTEXITCODE -eq 1060) { return }
            Start-Sleep -Milliseconds 100
        }
        throw 'Service removal could not be confirmed.'
    }
}
$binary = Join-Path $dest 'Collector.exe'
function Set-CollectorDirectory([string]$Directory,[bool]$Private) {
    $security = [Security.AccessControl.DirectorySecurity]::new()
    $security.SetAccessRuleProtection($true,$false)
    $security.SetOwner($admins)
    foreach ($sid in @($admins,$systemSid,$identity,$owner)) {
        if ($Private -and $sid -eq $owner) { continue }
        $access = if ($sid -eq $identity -and $Private) { 'Modify' } elseif ($sid -eq $identity -or $sid -eq $owner) { 'ReadAndExecute' } else { 'FullControl' }
        $security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,$access,'ContainerInherit,ObjectInherit','None','Allow'))
    }
    [IO.Directory]::SetAccessControl($Directory,$security)
}
function Set-CollectorConfiguration {
    $identity = [Security.Principal.NTAccount]::new('NT SERVICE',$name).Translate([Security.Principal.SecurityIdentifier])
    $admins = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
    $systemSid = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
    Set-CollectorDirectory $dest $false
    [IO.Directory]::CreateDirectory($data) | Out-Null
    Set-CollectorDirectory $data $true
    [IO.File]::WriteAllText("$dest\owner.txt",$owner.Value,$utf8)
    [IO.File]::WriteAllText("$dest\home.txt",$SourceHome,$utf8)
    [IO.File]::WriteAllText("$dest\roots.json",(ConvertTo-Json -InputObject $Roots -Compress),$utf8)
}
function Install-Collector {
    if (Get-Service -Name $name -ErrorAction SilentlyContinue) { throw 'The collector is already registered.' }
    # Atomic rename refuses any existing destination, including junctions.
    $scratch = "$dest.$([guid]::NewGuid())"
    New-Item -ItemType Directory -Path $scratch | Out-Null
    try { [IO.Directory]::Move($scratch,$dest) }
    catch { [IO.Directory]::Delete($scratch); throw }
    $created = $false
    $starting = $false
    try {
        Copy-Collector
        Invoke-ServiceControl create
        $created = $true
        Invoke-ServiceControl privs $name SeChangeNotifyPrivilege
        Invoke-ServiceControl sidtype $name restricted
        Set-CollectorConfiguration
        Invoke-ServiceControl config $name start= auto
        $starting = $true
        Invoke-ServiceControl start $name
    } catch {
        $failureMessage = $_.Exception.Message
        try {
            if ($created) {
                if ($starting) {
                    Invoke-ServiceControl config $name start= disabled
                    Invoke-ServiceControl stop $name
                }
                Invoke-ServiceControl delete $name
            }
            # A failed start may have written private data. Preserve the ACLs and
            # never traverse service-writable contents or reuse them on retry.
            if ($starting) {
                [IO.Directory]::Move($dest,$scratch)
                Write-Warning "Preserved failed collector installation at $scratch"
            } else {
                [IO.Directory]::Delete($dest,$true)
            }
        } catch {
            throw "$failureMessage Rollback failed: $($_.Exception.Message) Inspect $name and $dest before retrying."
        }
        throw
    }
}
Install-Collector
