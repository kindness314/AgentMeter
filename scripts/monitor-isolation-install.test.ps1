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
} finally { Remove-Item -LiteralPath $root -Recurse -Force }
