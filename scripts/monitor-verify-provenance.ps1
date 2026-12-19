[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Archive,
    [Parameter(Mandatory)][string]$SourceCommit,
    [Parameter(Mandatory)][string]$TrustedRoot
)
$ErrorActionPreference = 'Stop'
# Obtain the expected commit and gh attestation trusted-root output independently of the artifact.
if ($SourceCommit -cnotmatch '\A[0-9a-fA-F]{40}\z') { throw 'Invalid source commit' }
$SourceCommit = $SourceCommit.ToLowerInvariant()
& "$PSScriptRoot\monitor-verify-release.ps1" -Archive $Archive -LocalUnsigned | Out-Null
$zip = (Get-Item -LiteralPath $Archive).FullName
$bundle = "$zip.jsonl"
if (![IO.File]::Exists($bundle)) { throw 'Missing provenance bundle' }
if (!(Test-Path -LiteralPath $TrustedRoot -PathType Leaf)) { throw 'Missing trusted root' }
$root = (Get-Item -LiteralPath $TrustedRoot).FullName
$repository = 'kindness314/AgentMeter'
$workflow = "$repository/.github/workflows/monitor-provenance.yml"
$gh = Get-Command gh.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1
foreach ($subject in @($zip, "$zip.sha256")) {
    & $gh.Source attestation verify $subject --hostname github.com --repo $repository `
        --bundle $bundle --custom-trusted-root $root --deny-self-hosted-runners `
        --signer-workflow $workflow --signer-digest $SourceCommit `
        --source-ref refs/heads/main --source-digest $SourceCommit `
        --predicate-type https://slsa.dev/provenance/v1
    if ($LASTEXITCODE -ne 0) { throw "GitHub provenance verification failed: $subject" }
}
Write-Output "Verified unsigned ZIP and checksum from $workflow at $SourceCommit"
