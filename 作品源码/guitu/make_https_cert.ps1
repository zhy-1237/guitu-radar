# Generate a local self-signed HTTPS certificate for the phone demo (run once, valid 2 years)
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File make_https_cert.ps1
$ErrorActionPreference = "Stop"

$dir = Join-Path $PSScriptRoot "certs"
New-Item -ItemType Directory -Force -Path $dir | Out-Null

# Collect all local IPv4 addresses so the phone can use whichever network is active
$ips = @()
try {
    $ips = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop |
        Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" } |
        Select-Object -ExpandProperty IPAddress -Unique)
} catch { $ips = @() }
if ($ips.Count -eq 0) { $ips = @("127.0.0.1") }
Write-Host "LAN IPs for phone access: $($ips -join ', ')"

$ipSan = ($ips + @("127.0.0.1") | Select-Object -Unique | ForEach-Object { "IPAddress=$_" }) -join "&"
$san = "2.5.29.17={text}DNS=localhost&$ipSan"
$cert = New-SelfSignedCertificate `
    -Subject "CN=anbu-dev" `
    -CertStoreLocation "Cert:\CurrentUser\My" `
    -KeyAlgorithm RSA `
    -KeyLength 2048 `
    -NotAfter (Get-Date).AddYears(2) `
    -KeyExportPolicy Exportable `
    -FriendlyName "anbu-https-dev" `
    -TextExtension @($san)

$certPath = Join-Path $dir "anbu-dev-cert.pem"
$keyPath = Join-Path $dir "anbu-dev-key.pem"

$certPem = "-----BEGIN CERTIFICATE-----`r`n" +
    [Convert]::ToBase64String($cert.RawData, 'InsertLineBreaks') +
    "`r`n-----END CERTIFICATE-----`r`n"
Set-Content -Path $certPath -Value $certPem -Encoding ASCII

# --- minimal DER encoder, so this works on Windows PowerShell 5.1 too ---
function Get-DerLength([int]$len) {
    if ($len -lt 128) { return [byte[]]@([byte]$len) }
    $tmp = New-Object System.Collections.Generic.List[byte]
    $value = $len
    while ($value -gt 0) {
        $tmp.Insert(0, [byte]($value -band 0xFF))
        $value = $value -shr 8
    }
    return [byte[]](@([byte](0x80 -bor $tmp.Count)) + $tmp.ToArray())
}

function Get-DerTlv([byte]$tag, [byte[]]$value) {
    $out = New-Object System.Collections.Generic.List[byte]
    $out.Add($tag)
    $out.AddRange([byte[]](Get-DerLength $value.Length))
    $out.AddRange($value)
    return $out.ToArray()
}

function Get-DerInteger([byte[]]$bytes) {
    $i = 0
    while ($i -lt ($bytes.Length - 1) -and $bytes[$i] -eq 0) { $i++ }
    if ($i -gt 0) { $bytes = [byte[]]$bytes[$i..($bytes.Length - 1)] }
    if (($bytes[0] -band 0x80) -ne 0) { $bytes = [byte[]](@([byte]0) + $bytes) }
    return Get-DerTlv 0x02 $bytes
}

$rsa = [System.Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($cert)
$params = $rsa.ExportParameters($true)

$parts = New-Object System.Collections.Generic.List[object]
$parts.Add((Get-DerInteger ([byte[]]@(0))))
$parts.Add((Get-DerInteger ([byte[]]$params.Modulus)))
$parts.Add((Get-DerInteger ([byte[]]$params.Exponent)))
$parts.Add((Get-DerInteger ([byte[]]$params.D)))
$parts.Add((Get-DerInteger ([byte[]]$params.P)))
$parts.Add((Get-DerInteger ([byte[]]$params.Q)))
$parts.Add((Get-DerInteger ([byte[]]$params.DP)))
$parts.Add((Get-DerInteger ([byte[]]$params.DQ)))
$parts.Add((Get-DerInteger ([byte[]]$params.InverseQ)))

$body = New-Object System.Collections.Generic.List[byte]
foreach ($part in $parts) { $body.AddRange([byte[]]$part) }
$der = Get-DerTlv 0x30 $body.ToArray()
$keyPem = "-----BEGIN RSA PRIVATE KEY-----`r`n" +
    [Convert]::ToBase64String($der, 'InsertLineBreaks') +
    "`r`n-----END RSA PRIVATE KEY-----`r`n"
Set-Content -Path $keyPath -Value $keyPem -Encoding ASCII

# clean up the temporary cert in the user's personal store (only PEM files are used)
Remove-Item -Path "Cert:\CurrentUser\My\$($cert.Thumbprint)" -Force -ErrorAction SilentlyContinue

Write-Host "OK:"
Write-Host "  $certPath"
Write-Host "  $keyPath"
Write-Host "Certificate covers localhost / 127.0.0.1 / $($ips -join ' / ')"
