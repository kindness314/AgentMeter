#Requires -Version 5.1
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
# Load only orchestration. Never execute the elevated entry point or native commands.
$parseErrors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile("$PSScriptRoot\monitor-isolation.ps1", [ref]$null, [ref]$parseErrors)
if ($parseErrors) { throw ($parseErrors -join "`n") }
$transaction = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Install-Collector' }, $false)
if (!$transaction) { throw 'Missing collector transaction' }
. ([scriptblock]::Create($transaction.Extent.Text))
foreach ($functionName in 'Update-CollectorFiles','Assert-CollectorConfiguration') {
    $part = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $functionName }, $false)
    . ([scriptblock]::Create($part.Extent.Text))
}
$name = 'SyntheticCollector'
$root = Join-Path (Split-Path $PSScriptRoot) ('.tmp\desktop-isolation-' + [guid]::NewGuid())
$dest = Join-Path $root $name
$data = Join-Path $dest 'data'
$binary = 'synthetic'
function Get-Service { param($Name,$ErrorAction) $script:registered }
function Copy-Collector {
    Set-Content "$dest\Collector.exe" 'synthetic'
    if ($failure -eq 'copy') { throw 'copy' }
}
function Set-CollectorConfiguration {
    [void][IO.Directory]::CreateDirectory($data)
    if ($failure -eq 'acl') { throw 'acl' }
}
function Invoke-ServiceControl {
    $operation = $args[0]
    $script:calls += $operation
    if ($operation -eq 'start' -and $failure -eq 'start') { Set-Content "$data\history" 'private' }
    if ($operation -eq 'delete' -and $blockDelete) { throw 'delete blocked' }
    if ($operation -eq $failure) { throw $operation }
    if ($operation -eq 'create') { $script:registered = $true }
    if ($operation -eq 'delete') { $script:registered = $false }
}
function Assert-Rejected {
    try { Install-Collector } catch {
        if ($failure -and $_.Exception.Message -ne $failure) { throw }
        return
    }
    throw 'Unexpected installation success'
}
[void][IO.Directory]::CreateDirectory($root)
try {
    $failure = ''
    $blockDelete = $false
    $calls = @()
    $registered = $true
    Assert-Rejected
    if ($calls.Count -or (Test-Path $dest)) { throw 'Touched existing service' }
    $registered = $false
    [void][IO.Directory]::CreateDirectory($dest)
    Set-Content "$dest\keep" 'unrelated'
    Assert-Rejected
    if ($calls.Count -or (Get-Content "$dest\keep") -ne 'unrelated') { throw 'Changed existing directory' }
    Remove-Item -LiteralPath $dest -Recurse
    foreach ($failure in 'copy','create','privs','sidtype','acl','config','start') {
        $calls = @()
        Assert-Rejected
        if ($registered -or (Test-Path $dest)) { throw "Blocked retry after $failure" }
        if ($failure -in 'copy','create' -and ($calls -contains 'delete' -or $calls -contains 'stop')) { throw 'Touched unowned service' }
    }
    $saved = Get-ChildItem -LiteralPath $root -Directory
    if ((Get-Content "$($saved.FullName)\data\history") -ne 'private') { throw 'Lost private collector data' }
    $failure = ''
    Install-Collector
    if (!$registered -or !(Test-Path "$dest\Collector.exe") -or $calls[-1] -ne 'start') { throw 'Retry failed' }
    Remove-Item -LiteralPath $dest -Recurse
    $registered = $false
    $blockDelete = $true
    $failure = 'privs'
    try { Install-Collector; throw 'Unexpected success' } catch {
        if ($_.Exception.Message -notlike '*Rollback failed*delete blocked*') { throw }
    }
    if (!$registered -or !(Test-Path "$dest\Collector.exe")) { throw 'Deleted files before service removal' }
    Write-Output 'Synthetic collector rollback and retry passed.'
    # Only the SCM start/stop boundary is simulated. Exercise real file moves in both directions.
    $dest = Join-Path $root 'upgrade'
    $data = Join-Path $dest 'data'
    $owner = @{Value='owner'}
    $SourceHome = 'fixture'
    $Roots = @('fixture\one','fixture\two')
    [void][IO.Directory]::CreateDirectory($data)
    foreach ($file in 'Collector.exe','monitor-worker.exe','monitor-isolation.cs','e_sqlcipher.dll') { Set-Content "$dest\$file" 'old' }
    [IO.File]::WriteAllText("$dest\owner.txt",$owner.Value)
    [IO.File]::WriteAllText("$dest\home.txt",$SourceHome)
    [IO.File]::WriteAllText("$dest\roots.json",(ConvertTo-Json -InputObject $Roots -Compress))
    Set-Content "$data\history.db.key" 'key'
    Set-Content "$data\history.db" 'private'
    Assert-CollectorConfiguration
    $Roots = @('fixture\other')
    $rejected = $false
    try { Assert-CollectorConfiguration } catch { $rejected = $true }
    if (!$rejected) { throw 'Changed source permissions during upgrade' }
    $Roots = @('fixture\one','fixture\two')
    $files = @('Collector.exe','monitor-runtime.exe','monitor-native.dll','monitor-worker.js','monitor-worker.js.sha256','monitor-isolation.cs','e_sqlcipher.dll')
    $running = $true
    function Stop-ExistingCollector { $script:running = $false }
    function Start-ExistingCollector([bool]$CheckReady) {
        if ($CheckReady -and $failStart) { throw 'worker unavailable' }
        $script:running = $true
    }
    foreach ($scenario in 'locked','failed','success','stopped') {
        $failStart = $scenario -eq 'failed'
        $running = $scenario -ne 'stopped'
        $stage = Join-Path $dest 'stage'
        [void][IO.Directory]::CreateDirectory($stage)
        foreach ($file in $files) { Set-Content "$stage\$file" 'updated' }
        $locked = if ($scenario -eq 'locked') { [IO.File]::OpenRead("$dest\e_sqlcipher.dll") }
        $rejected = $false
        try { Update-CollectorFiles $stage $running } catch {
            $rejected = $true
            if ($scenario -notin 'locked','failed') { throw }
        } finally { if ($locked) { $locked.Dispose() } }
        if ($rejected -ne ($scenario -in 'locked','failed') -or $running -ne ($scenario -ne 'stopped')) { throw "Incorrect service state after $scenario" }
        if ($rejected) {
            if ((Get-Content "$dest\Collector.exe") -ne 'old' -or !(Test-Path "$dest\monitor-worker.exe") -or (Test-Path "$dest\monitor-native.dll")) { throw 'Broken rollback' }
        } else {
            foreach ($file in $files) { if ((Get-Content "$dest\$file") -ne 'updated') { throw "Missing $file" } }
            if (Test-Path "$dest\monitor-worker.exe") { throw 'Obsolete worker left active' }
        }
        Assert-CollectorConfiguration
        if ((Get-Content "$data\history.db") -ne 'private' -or (Get-Content "$data\history.db.key") -ne 'key') { throw 'Lost private data' }
        if (Test-Path $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
    }
    Write-Output 'Collector upgrade, startup rollback, locked files and existing configuration passed.'
} finally { Remove-Item -LiteralPath $root -Recurse -Force }
