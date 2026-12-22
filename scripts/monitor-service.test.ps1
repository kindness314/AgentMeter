#Requires -Version 5.1
#Requires -RunAsAdministrator
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Archive)
$ErrorActionPreference = 'Stop'
# Never exercise SCM or edit a developer's profile on a workstation/self-hosted runner.
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:GITHUB_REPOSITORY -ne 'kindness314/AgentMeter' -or $env:GITHUB_REF -ne 'refs/heads/main' -or
    $env:GITHUB_EVENT_NAME -ne 'workflow_dispatch' -or $env:RUNNER_OS -ne 'Windows') { throw 'Disposable GitHub Windows runner required' }
$name = 'AgentMeterCollector'
$dest = Join-Path $env:ProgramFiles $name
$root = Join-Path $env:RUNNER_TEMP ('AgentMeter-' + [guid]::NewGuid())
$source = Join-Path $env:USERPROFILE '.pi\agent\sessions'
if ((Get-Service $name -ErrorAction SilentlyContinue) -or (Test-Path $dest) -or (Test-Path $source)) { throw 'Expected a clean runner' }
& "$PSScriptRoot\monitor-verify-release.ps1" -Archive $Archive -LocalUnsigned
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.Security
[IO.Compression.ZipFile]::ExtractToDirectory($Archive,$root)
$app = Join-Path $root 'payload\resources\app'
$hashes = Get-Content -LiteralPath "$root\files.json" -Raw -Encoding UTF8 | ConvertFrom-Json
$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
[void][IO.Directory]::CreateDirectory($source)
function Read-Reply($Process) {
    do {
        $next = $Process.StandardOutput.ReadLineAsync()
        if (!$next.Wait(15000) -or !$next.Result) { throw 'Missing service reply' }
        $reply = $next.Result | ConvertFrom-Json
        Write-Host "Service reply type $($reply.type)"
    } while ($reply.type -in @('changed','maintenance'))
    return $reply
}
function Test-Client([int]$Expected, [switch]$Append) {
    $start = [Diagnostics.ProcessStartInfo]::new("$dest\Collector.exe",'client')
    $start.UseShellExecute = $false
    $start.RedirectStandardInput = $start.RedirectStandardOutput = $true
    $client = [Diagnostics.Process]::Start($start)
    try {
        Write-Host "Checking service with expected total $Expected"
        if ((Read-Reply $client).type -ne 'ready') { throw 'Service not ready' }
        # A reopened database can serve its last committed totals before the initial scan ends.
        $deadline = [DateTime]::UtcNow.AddSeconds(15)
        do {
            $client.StandardInput.WriteLine('{"type":"dashboard"}')
            $reply = Read-Reply $client
            if ($reply.type -ne 'summary') { throw 'Expected a dashboard summary' }
            if ($reply.status -ne 'scanning') { break }
            Start-Sleep -Milliseconds 100
        } while ([DateTime]::UtcNow -lt $deadline)
        if ($reply.status -eq 'scanning' -or $reply.total -ne $Expected -or @($reply.sources).Count -ne 1) {
            throw "Background data mismatch ($($reply.status), total $($reply.total), sources $(@($reply.sources).Count), read $($reply.sources.filesRead), failed $($reply.sources.filesFailed), $($reply.sources.error))"
        }
        if ($Append) {
            [IO.File]::AppendAllText($log,'{"type":"message","id":"b","timestamp":"2026-01-01T00:02:00Z","message":{"role":"assistant","usage":{"input":2,"output":4}}}' + "`n")
            $change = $client.StandardOutput.ReadLineAsync()
            if (!$change.Wait(15000) -or ($change.Result | ConvertFrom-Json).type -ne 'changed') { throw 'No service notification' }
            $client.StandardInput.WriteLine('{"type":"dashboard"}')
            $updated = Read-Reply $client
            if ($updated.type -ne 'summary' -or $updated.total -ne 23) { throw 'Live data mismatch' }
        }
        $client.StandardInput.WriteLine('{"type":"backupCopy","root":null}')
        if ((Read-Reply $client).ok -ne $false) { throw 'External copy accepted' }
        $client.StandardInput.WriteLine('{"type":"shutdown"}')
        if (!$client.WaitForExit(10000) -or $client.ExitCode) { throw 'Client disconnect failed' }
    } finally { if (!$client.HasExited) { $client.Kill() }; $client.Dispose() }
}
$install = @{
    OwnerSid = $owner.Value; SourceHome = $env:USERPROFILE; Roots = @($source)
    RuntimeSha256 = $hashes.'resources\app\.tmp\monitor-runtime.exe'
    WorkerSha256 = $hashes.'resources\app\.tmp\monitor-worker.js'
    NativeSha256 = $hashes.'resources\app\.tmp\monitor-native.dll'
    DllSha256 = $hashes.'resources\app\.tmp\e_sqlcipher.dll'
    HostSha256 = $hashes.'resources\app\scripts\monitor-isolation.cs'
}
try {
    & "$app\scripts\monitor-isolation.ps1" @install
    $account = [Security.Principal.NTAccount]::new('NT SERVICE',$name).Translate([Security.Principal.SecurityIdentifier])
    # The restricted worker resolves each path component. No inheritance or directory listing on parents.
    for ($parent = Split-Path $source; $parent.StartsWith($env:USERPROFILE + '\') -or $parent -eq $env:USERPROFILE; $parent = Split-Path $parent) {
        & icacls.exe $parent /grant "*$($account.Value):(X,RA)"
        if ($LASTEXITCODE) { throw 'Parent traversal grant failed' }
    }
    & icacls.exe $source /grant "*$($account.Value):(OI)(CI)(R)" "*$($account.Value):(CI)(X)"
    if ($LASTEXITCODE) { throw 'Read grant failed' }
    Stop-Service $name
    $acl = Get-Acl -LiteralPath "$dest\data"
    $expected = @($account.Value,'S-1-5-18','S-1-5-32-544')
    foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
        if ($rule.IdentityReference.Value -notin $expected) { throw 'Unexpected data access' }
    }
    if (!$acl.AreAccessRulesProtected) { throw 'Data ACL inherits permissions' }
    $sample = @'
{"type":"session","id":"service","timestamp":"2026-01-01T00:00:00Z"}
{"type":"message","id":"a","timestamp":"2026-01-01T00:01:00Z","message":{"role":"assistant","usage":{"input":10,"output":7}}}
'@
    $log = Join-Path $source 'sample.jsonl'
    [IO.File]::WriteAllText($log,$sample + "`n")
    Start-Service $name
    Test-Client 17 -Append
    try {
        [void][Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes("$dest\data\history.db.key"),$null,'CurrentUser')
        throw 'Desktop identity decrypted the service key'
    } catch [Security.Cryptography.CryptographicException] { }
    Stop-Service $name
    if (Get-Process -Name monitor-runtime -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq "$dest\monitor-runtime.exe" }) { throw 'Orphaned collector worker' }
    [IO.File]::Delete($log)
    Start-Service $name
    Test-Client 23
    $keyHash = (Get-FileHash "$dest\data\history.db.key").Hash
    $dataAcl = (Get-Acl "$dest\data").Sddl
    & "$app\scripts\monitor-isolation.ps1" @install -Upgrade
    Test-Client 23
    if ((Get-FileHash "$dest\data\history.db.key").Hash -ne $keyHash -or (Get-Acl "$dest\data").Sddl -ne $dataAcl) {
        throw 'Upgrade changed the key or data ACL'
    }
    Write-Output 'SCM identity, restricted ACL, DPAPI isolation, background collection and restart passed.'
} finally {
    if (Get-Service $name -ErrorAction SilentlyContinue) {
        Stop-Service $name
        & sc.exe delete $name
        if ($LASTEXITCODE) { throw 'Service cleanup failed' }
    }
}
