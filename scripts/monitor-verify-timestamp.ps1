[CmdletBinding()]
param([Parameter(Mandatory)][string]$File, [Parameter(Mandatory)][string]$CertificateSha256)
$ErrorActionPreference = 'Stop'
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1"
$verified = Get-AuthenticodeSignature -LiteralPath $File
if ($verified.Status -ne 'Valid' -or !$verified.SignerCertificate) { throw 'Invalid Authenticode signature' }
$hash = [Security.Cryptography.SHA256]::Create()
try { $pin = [BitConverter]::ToString($hash.ComputeHash($verified.SignerCertificate.RawData)).Replace('-', '') }
finally { $hash.Dispose() }
if ($pin -ne $CertificateSha256) { throw 'Unexpected Authenticode publisher' }
$timestamp = $verified.TimeStamperCertificate
$usage = [Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.8')
$chain = [Security.Cryptography.X509Certificates.X509Chain]::new()
try {
    [void]$chain.ChainPolicy.ApplicationPolicy.Add($usage)
    $chain.ChainPolicy.RevocationMode = 'Online'
    if (!$timestamp -or $timestamp.Extensions['2.5.29.37'].EnhancedKeyUsages.Value -notcontains $usage.Value -or
        !$chain.Build($timestamp)) { throw 'Missing or untrusted Authenticode timestamp' }
} finally { $chain.Dispose() }
