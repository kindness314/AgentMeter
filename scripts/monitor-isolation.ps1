#Requires -Version 5.1
#Requires -RunAsAdministrator
# Run only from administrator-controlled media after independently authenticating this
# script and all five SHA-256 values. Never elevate the per-user desktop installer.
[CmdletBinding()]
param(
    [switch]$Upgrade,
    [Parameter(Mandatory)][string]$OwnerSid,
    [Parameter(Mandatory)][string]$SourceHome,
    [Parameter(Mandatory)][string[]]$Roots,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$RuntimeSha256,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$WorkerSha256,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$NativeSha256,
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
function Copy-Collector([string]$dest) {
    Copy-VerifiedFile "$PSScriptRoot\..\.tmp\monitor-runtime.exe" 'monitor-runtime.exe' $RuntimeSha256
    Copy-VerifiedFile "$PSScriptRoot\..\.tmp\monitor-worker.js" 'monitor-worker.js' $WorkerSha256
    Copy-VerifiedFile "$PSScriptRoot\..\.tmp\monitor-native.dll" 'monitor-native.dll' $NativeSha256
    # Pin the independently supplied hash in the administrator-controlled service directory.
    [IO.File]::WriteAllText((Join-Path $dest 'monitor-worker.js.sha256'),$WorkerSha256.ToLowerInvariant(),$utf8)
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
        Copy-Collector $dest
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
function Assert-CollectorConfiguration {
    foreach ($path in @($data,"$dest\Collector.exe","$dest\owner.txt","$dest\home.txt","$dest\roots.json")) {
        if ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected collector link.' }
    }
    if (![IO.Directory]::Exists($data) -or [IO.File]::ReadAllText("$dest\owner.txt") -ne $owner.Value -or
        [IO.File]::ReadAllText("$dest\home.txt") -ne $SourceHome -or
        [IO.File]::ReadAllText("$dest\roots.json") -ne (ConvertTo-Json -InputObject $Roots -Compress)) {
        throw 'Upgrade requires the original owner, home and ordered source roots.'
    }
}
function Stop-ExistingCollector {
    $service = Get-Service -Name $name
    if ($service.Status -eq 'StartPending') { $service.WaitForStatus('Running',[TimeSpan]::FromSeconds(15)) }
    if ($service.Status -eq 'Running') { $service.Stop() }
    $service.WaitForStatus('Stopped',[TimeSpan]::FromSeconds(30))
}
function Start-ExistingCollector([bool]$CheckReady) {
    $service = Get-Service -Name $name
    if ($CheckReady) { $service.Start([string[]]@('upgrade')) } else { $service.Start() }
    $service.WaitForStatus('Running',[TimeSpan]::FromSeconds(70))
}
function Update-CollectorFiles([string]$Stage,[bool]$WasRunning) {
    # Never move or enumerate the service-writable data tree. Keep old files until startup succeeds.
    $files = @('Collector.exe','monitor-isolation.cs','monitor-runtime.exe','monitor-worker.js',
        'monitor-worker.js.sha256','monitor-native.dll','e_sqlcipher.dll')
    $old = Join-Path $Stage 'previous'
    [void][IO.Directory]::CreateDirectory($old)
    $saved = @()
    $placed = @()
    if ($WasRunning) { Stop-ExistingCollector }
    try {
        foreach ($file in ($files + 'monitor-worker.exe')) {
            $path = Join-Path $dest $file
            if (![IO.File]::Exists($path)) { continue }
            if ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected collector link.' }
            [IO.File]::Move($path,"$old\$file")
            $saved += $file
        }
        foreach ($file in $files) {
            [IO.File]::Move("$Stage\$file","$dest\$file")
            $placed += $file
        }
        if ($WasRunning) { Start-ExistingCollector $true }
    } catch {
        $failureMessage = $_.Exception.Message
        try {
            if ($WasRunning) { Stop-ExistingCollector }
            foreach ($file in $placed) { [IO.File]::Move("$dest\$file","$Stage\$file") }
            foreach ($file in $saved) { [IO.File]::Move("$old\$file","$dest\$file") }
            if ($WasRunning) { Start-ExistingCollector $false }
        } catch {
            throw "$failureMessage Rollback failed: $($_.Exception.Message) Inspect $dest and $old."
        }
        throw
    }
    foreach ($file in $saved) { [IO.File]::Delete("$old\$file") }
}
function Update-Collector {
    $service = Get-Service -Name $name
    $registration = "HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Services\$name"
    if ($service.Status -notin 'Stopped','Running' -or
        [Microsoft.Win32.Registry]::GetValue($registration,'ImagePath',$null) -ne ('"' + $binary + '"') -or
        [Microsoft.Win32.Registry]::GetValue($registration,'ObjectName',$null) -ne "NT SERVICE\$name" -or
        ([IO.File]::GetAttributes($dest) -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected collector registration or state.' }
    $acl = [IO.Directory]::GetAccessControl($dest)
    if (!$acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne 'S-1-5-32-544') {
        throw 'Unexpected collector directory permissions.'
    }
    foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
        if ($rule.IdentityReference.Value -notin 'S-1-5-18','S-1-5-32-544' -and
            ($rule.FileSystemRights -band -bnot [Security.AccessControl.FileSystemRights]'ReadAndExecute,Synchronize')) {
            throw 'Unexpected collector directory access.'
        }
    }
    Assert-CollectorConfiguration
    $stage = Join-Path $dest 'upgrade'
    # Refuse concurrent upgrades and preserve an interrupted transaction for recovery.
    New-Item -ItemType Directory -Path $stage -ErrorAction Stop | Out-Null
    try {
        Copy-Collector $stage
        Update-CollectorFiles $stage ($service.Status -eq 'Running')
    } finally {
        $old = Join-Path $stage 'previous'
        if ([IO.Directory]::Exists($old) -and [IO.Directory]::GetFileSystemEntries($old).Length) {
            Write-Warning "Previous collector files retained at $old"
        } else { [IO.Directory]::Delete($stage,$true) }
    }
}
if ($Upgrade) { Update-Collector } else { Install-Collector }
