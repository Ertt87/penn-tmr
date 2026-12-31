#requires -Version 7.4
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $OutputDirectory,
    [Parameter(Mandatory)][ipaddress] $ReceiverIp
)

$ErrorActionPreference = 'Stop'
if ($ReceiverIp.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) {
    throw 'Use the IPv4 address set in proxy --listen.'
}
$target = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
if (Test-Path -LiteralPath $target) { throw 'Choose a new directory under a private local folder.' }
if (-not (Test-Path -LiteralPath (Split-Path -Parent $target) -PathType Container)) {
    throw 'The private parent directory must already exist.'
}

$key = [System.Security.Cryptography.RSA]::Create(3072)
try {
    $req = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
        "CN=DairyPlan Pilot $ReceiverIp", $key,
        [System.Security.Cryptography.HashAlgorithmName]::SHA256,
        [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $san = [System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
    $san.AddIpAddress($ReceiverIp)
    $req.CertificateExtensions.Add($san.Build())
    $req.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new(
        $false, $false, 0, $true))
    $req.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new(
        [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature, $true))
    $eku = [System.Security.Cryptography.OidCollection]::new()
    [void] $eku.Add([System.Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.1'))
    $req.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new(
        $eku, $false))
    $req.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509SubjectKeyIdentifierExtension]::new(
        $req.PublicKey, $false))
    $now = [DateTimeOffset]::UtcNow
    $cert = $req.CreateSelfSigned($now.AddMinutes(-5), $now.AddDays(14))
    try {
        New-Item -ItemType Directory -Path $target | Out-Null
        $cert.ExportCertificatePem() | Set-Content -LiteralPath (Join-Path $target 'server.pem') -Encoding ascii
        $key.ExportPkcs8PrivateKeyPem() | Set-Content -LiteralPath (Join-Path $target 'private.pem') -Encoding ascii
        Write-Output "Files created in $target. Copy only server.pem to the agent as trust/ca.pem."
    } finally { $cert.Dispose() }
} finally { $key.Dispose() }
