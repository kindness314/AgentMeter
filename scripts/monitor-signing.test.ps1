$ErrorActionPreference = 'Stop'
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1"
Add-Type -AssemblyName System.IO.Compression.FileSystem
$root = Join-Path (Split-Path $PSScriptRoot) ('.tmp\release-signing-' + [guid]::NewGuid())
$archive = "$root\.tmp\release\AgentMeter-1.2.3-win-x64.zip"
$verify = "$PSScriptRoot\monitor-verify-release.ps1"
$localArchive = $archive.Replace('.zip', '-unsigned.zip')
$pin = 'a' * 64
$timestamp = 'http://timestamp.example.invalid'
$provenance = "$PSScriptRoot\monitor-verify-provenance.ps1"
$commit = 'b' * 40
function Assert-Rejected([scriptblock]$Action, [string]$Reason) {
    try { & $Action } catch {
        if ($_.FullyQualifiedErrorId -notlike "$Reason*") { throw }
        return
    }
    throw "Expected rejection: $Reason"
}
try {
    [void][IO.Directory]::CreateDirectory("$root\scripts")
    [void][IO.Directory]::CreateDirectory((Split-Path $archive))
    Copy-Item -LiteralPath "$PSScriptRoot\monitor-release.ps1" "$root\scripts"
    Copy-Item -LiteralPath $verify, "$PSScriptRoot\monitor-package.test.ps1" "$root\scripts"
    $packageTest = "$root\scripts\monitor-package.test.ps1"
    Assert-Rejected { & "$PSScriptRoot\monitor-verify-timestamp.ps1" -File $packageTest -CertificateSha256 $pin } 'Invalid Authenticode signature'
    Set-Content -LiteralPath "$root\package.json" -Value '{"version":"1.2.3"}' -Encoding ASCII
    $release = "$root\scripts\monitor-release.ps1"
    Assert-Rejected { & $release } 'Invalid signing certificate SHA256'
    Assert-Rejected { & $release -LocalUnsigned:$false } 'Invalid signing certificate SHA256'
    Assert-Rejected { & $release -LocalUnsigned -SigningCertificateSha256 $pin } 'Conflicting release options'
    Assert-Rejected { & $release -LocalUnsigned -SigningCertificateSha256 '' } 'Conflicting release options'
    Assert-Rejected { & $release -LocalUnsigned -TimestampServer '' } 'Conflicting release options'
    Assert-Rejected { & $release -SigningCertificateSha256 $pin } 'Invalid timestamp server'
    foreach ($server in @('file:///tmp', 'http://user@host', 'relative', 'http://host/#fragment')) {
        Assert-Rejected { & $release -SigningCertificateSha256 $pin -TimestampServer $server } 'Invalid timestamp server'
    }
    Assert-Rejected { & $packageTest } 'Invalid trusted certificate SHA256'
    Assert-Rejected { & $packageTest -LocalUnsigned -TrustedCertificateSha256 $pin } 'Conflicting verification options'
    foreach ($invalid in @('', ' ', ('A' * 40), ($pin + "`n"), ('Z' * 64))) {
        Assert-Rejected { & $release -SigningCertificateSha256 $invalid } 'Invalid signing certificate SHA256'
    }
    # An orphaned signature must not be paired with a new unsigned archive.
    Set-Content -LiteralPath "$archive.sha256.p7m" -Value 'existing signature' -Encoding ASCII
    Assert-Rejected { & $release -SigningCertificateSha256 $pin -TimestampServer $timestamp } 'Release already exists'
    if ((Get-Content -LiteralPath "$archive.sha256.p7m") -cne 'existing signature') { throw 'Signature overwritten' }
    Remove-Item -LiteralPath "$archive.sha256.p7m"

    [IO.Compression.ZipFile]::CreateFromDirectory("$root\scripts", $archive)
    $hash = (Get-FileHash -LiteralPath $archive).Hash
    Set-Content -LiteralPath "$archive.sha256" -Value "$hash  AgentMeter-1.2.3-win-x64.zip" -Encoding ASCII
    Assert-Rejected { & $verify -Archive $archive } 'Invalid trusted certificate SHA256'
    Assert-Rejected { & $verify -Archive $archive -TrustedCertificateSha256 '*' } 'Invalid trusted certificate SHA256'
    Assert-Rejected { & $verify -Archive $archive -TrustedCertificateSha256 $pin } 'Missing package signature'
    Assert-Rejected { & $verify -Archive $archive -LocalUnsigned } 'Unexpected archive name'
    Assert-Rejected { & $packageTest -TrustedCertificateSha256 $pin } 'Missing package signature'
    Copy-Item -LiteralPath $archive $localArchive
    Copy-Item -LiteralPath "$archive.sha256" "$localArchive.sha256"
    Assert-Rejected { & $packageTest -LocalUnsigned } 'Archive checksum mismatch'
    Assert-Rejected { & $provenance -Archive $localArchive -SourceCommit $commit -TrustedRoot $archive } 'Archive checksum mismatch'
    Set-Content -LiteralPath "$localArchive.sha256" -Value "$hash  AgentMeter-1.2.3-win-x64-unsigned.zip" -Encoding ASCII
    & $verify -Archive $localArchive -LocalUnsigned
    Assert-Rejected { & $provenance -Archive $localArchive -SourceCommit main -TrustedRoot $archive } 'Invalid source commit'
    Assert-Rejected { & $provenance -Archive $localArchive -SourceCommit $commit -TrustedRoot $archive } 'Missing provenance bundle'
    Set-Content -LiteralPath "$localArchive.jsonl" -Value '{}' -Encoding ASCII
    Assert-Rejected { & $provenance -Archive $localArchive -SourceCommit $commit -TrustedRoot "$root\missing" } 'Missing trusted root'
    Assert-Rejected { & $verify -Archive $localArchive -TrustedCertificateSha256 $pin } 'Unexpected archive name'
    Assert-Rejected { & $verify -Archive $localArchive -LocalUnsigned -TrustedCertificateSha256 '' } 'Conflicting verification options'
    Set-Content -LiteralPath "$localArchive.sha256.p7m" -Value 'existing signature' -Encoding ASCII
    Assert-Rejected { & $packageTest -LocalUnsigned } 'Unexpected package signature'
    Remove-Item -LiteralPath $localArchive, "$localArchive.sha256"
    Assert-Rejected { & $release -LocalUnsigned } 'Release already exists'
    if ((Get-Content -LiteralPath "$localArchive.sha256.p7m") -cne 'existing signature') { throw 'Local signature overwritten' }
    Copy-Item -LiteralPath "$archive.sha256" "$archive.sha256.p7m"
    Assert-Rejected { & $verify -Archive $archive -TrustedCertificateSha256 $pin } 'Invalid package signature'
    [IO.File]::AppendAllText($archive, 'modified')
    Assert-Rejected { & $verify -Archive $archive -TrustedCertificateSha256 $pin } 'Archive checksum mismatch'
    Write-Output 'Invalid signing configuration, stale signature, unsigned and modified package rejection passed.'
} finally {
    if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
