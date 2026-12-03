param(
  [Parameter(Mandatory=$true)][string]$ProfilePath,
  [ValidateSet('Configure','Renew')][string]$Mode='Configure'
)
$ErrorActionPreference='Stop'
$directory=Split-Path -Parent $ProfilePath
if ($Mode -eq 'Renew') {
  $profileData=Get-Content -LiteralPath $ProfilePath -Raw | ConvertFrom-Json
  $profileData.token=Read-Host 'New encrypted bank device token' -AsSecureString | ConvertFrom-SecureString
} else {
  $origin=Read-Host 'Budget HQ Pro HTTPS origin (Enter for https://budgethqpro.com)'
  if (-not $origin.Trim()) { $origin='https://budgethqpro.com' }
  $profileData=[ordered]@{
    origin=$origin.Trim()
    token=(Read-Host 'Encrypted bank device token' -AsSecureString | ConvertFrom-SecureString)
    recovery=(Read-Host 'Encrypted budget recovery key' -AsSecureString | ConvertFrom-SecureString)
    bank=(Read-Host 'New SimpleFIN Bridge setup token' -AsSecureString | ConvertFrom-SecureString)
    bankKind='setup'
    rules=(ConvertTo-SecureString '[]' -AsPlainText -Force | ConvertFrom-SecureString)
  }
}
[IO.Directory]::CreateDirectory($directory) | Out-Null
$next=$ProfilePath+'.'+[Guid]::NewGuid().ToString('N')+'.tmp'
[IO.File]::WriteAllText($next,($profileData | ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false))
if ([IO.File]::Exists($ProfilePath)) { [IO.File]::Replace($next,$ProfilePath,$null) }
else { [IO.File]::Move($next,$ProfilePath) }
