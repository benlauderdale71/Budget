param(
  [Parameter(Mandatory=$true)][string]$Node,
  [Parameter(Mandatory=$true)][string]$Root
)
$ErrorActionPreference='Stop'
Set-Location -LiteralPath $Root
& $Node --import tsx scripts/encrypted-bank-sync.ts once
exit $LASTEXITCODE
