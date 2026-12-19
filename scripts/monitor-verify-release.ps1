[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Archive,
    [string]$TrustedCertificateSha256,
    [switch]$LocalUnsigned
)
$ErrorActionPreference = 'Stop'
# Supply this pin independently of the download. Never infer trust from the CMS or the ZIP.
if ($LocalUnsigned -and $PSBoundParameters.ContainsKey('TrustedCertificateSha256')) { throw 'Conflicting verification options' }
if (!$LocalUnsigned -and $TrustedCertificateSha256 -cnotmatch '\A[0-9A-Fa-f]{64}\z') { throw 'Invalid trusted certificate SHA256' }
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1"
$zip = Get-Item -LiteralPath $Archive
if ($zip -isnot [IO.FileInfo] -or $zip.Extension -ine '.zip') { throw 'Expected a ZIP file' }
$suffix = if ($LocalUnsigned) { '-unsigned' } else { '' }
if ($zip.Name -cnotmatch ('\AAgentMeter-[0-9]+\.[0-9]+\.[0-9]+([-+][a-zA-Z0-9.+-]+)?-win-x64' + $suffix + '\.zip\z')) {
    throw 'Unexpected archive name'
}
$checksum = "$($zip.FullName).sha256"
$signature = "$checksum.p7m"
if ($LocalUnsigned) {
    if (Test-Path -LiteralPath $signature) { throw 'Unexpected package signature' }
} else {
    if (![IO.File]::Exists($signature)) { throw 'Missing package signature' }
    if ([IO.FileInfo]::new($signature).Length -gt 1MB) { throw 'Invalid package signature size' }
}

# Reconstruct the exact signed checksum line from the entire archive, without unpacking or running it.
$hash = (Get-FileHash -LiteralPath $zip.FullName -Algorithm SHA256).Hash
$expected = "$hash  $($zip.Name)`r`n"
if ([IO.FileInfo]::new($checksum).Length -ne $expected.Length -or
    ![string]::Equals([Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes($checksum)), $expected, [StringComparison]::Ordinal)) {
    throw 'Archive checksum mismatch'
}
if ($LocalUnsigned) {
    Write-Output "Local unsigned package $($zip.Name) SHA256 $hash (checksum only)"
    return
}
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'Windows certificate validation required' }
if ($PSVersionTable.PSEdition -eq 'Core') { Add-Type -AssemblyName System.Security.Cryptography.Pkcs }
else { Add-Type -AssemblyName System.Security }
$cms = [Security.Cryptography.Pkcs.SignedCms]::new()
try { $cms.Decode([IO.File]::ReadAllBytes($signature)) } catch [Security.Cryptography.CryptographicException] {
    throw 'Invalid package signature'
}
if ($cms.SignerInfos.Count -ne 1 -or $cms.ContentInfo.ContentType.Value -ne '1.2.840.113549.1.7.1' -or
    ![string]::Equals([Text.Encoding]::UTF8.GetString($cms.ContentInfo.Content), $expected, [StringComparison]::Ordinal)) {
    throw 'Package signature does not cover this archive'
}
$signer = $cms.SignerInfos[0]
$certificate = $signer.Certificate
if (!$certificate -or $signer.SignerIdentifier.Type -ne 'IssuerAndSerialNumber' -or
    $signer.DigestAlgorithm.Value -ne '2.16.840.1.101.3.4.2.1') { throw 'Expected a SHA256 publisher signature' }
$sha256 = [Security.Cryptography.SHA256]::Create()
try { $fingerprint = [BitConverter]::ToString($sha256.ComputeHash($certificate.RawData)).Replace('-', '') }
finally { $sha256.Dispose() }
if ($fingerprint -ne $TrustedCertificateSha256) { throw 'Unexpected publisher certificate' }

# Check the signature first, then validate the pinned signer under Windows code signing policy.
$cms.CheckSignature($true)
$codeSigning = [Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.3')
$keyUsage = $certificate.Extensions['2.5.29.15']
if ($certificate.Extensions['2.5.29.37'].EnhancedKeyUsages.Value -notcontains $codeSigning.Value -or
    ($keyUsage -and !($keyUsage.KeyUsages -band [Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature))) {
    throw 'Publisher certificate is not authorized for code signing'
}
$chain = [Security.Cryptography.X509Certificates.X509Chain]::new()
try {
    [void]$chain.ChainPolicy.ApplicationPolicy.Add($codeSigning)
    $chain.ChainPolicy.RevocationMode = 'Online'
    $chain.ChainPolicy.ExtraStore.AddRange($cms.Certificates)
    if (!$chain.Build($certificate)) { throw 'Publisher certificate chain or revocation check failed' }
} finally { $chain.Dispose() }
Write-Output "Verified $($zip.Name) SHA256 $hash publisher certificate SHA256 $fingerprint"
