# Builds (or rebuilds) an empty throwaway copy of the ISPL schema for the smoke test.
# Usage:  .\test\build-test-db.ps1                      (server ".", database ISPL_ApiTest, Windows auth)
#         .\test\build-test-db.ps1 -Server MYBOX\SQLEXPRESS -Database ISPL_ApiTest
param(
    [string]$Server = '.',
    [string]$Database = 'ISPL_ApiTest',
    [string]$SqlDir = (Join-Path $PSScriptRoot '..\..\sql')
)
$ErrorActionPreference = 'Stop'
if ($Database -notmatch 'Test$') { throw "Database name must end in 'Test' (got '$Database')." }

$sqlDir = Resolve-Path $SqlDir
$tmp = Join-Path ([IO.Path]::GetTempPath()) "ispl-test-db"
New-Item -ItemType Directory -Force $tmp | Out-Null

function Invoke-Sql([string[]]$SqlArgs) {
    & sqlcmd -S $Server -E -b -I @SqlArgs
    if ($LASTEXITCODE -ne 0) { throw "sqlcmd failed: $SqlArgs" }
}

Write-Host "Recreating $Database on $Server"
Invoke-Sql @('-Q', "IF DB_ID(N'$Database') IS NOT NULL BEGIN ALTER DATABASE [$Database] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [$Database]; END; CREATE DATABASE [$Database];")

foreach ($f in '02_create_tables', '03_create_views', '05_create_live_views', '06_seed_lookups', '07_create_vw_ballbyball') {
    $text = Get-Content (Join-Path $sqlDir "$f.sql") -Raw -Encoding UTF8
    $text = $text -replace '(?m)^USE ISPL;', "USE [$Database];"
    if ($f -eq '06_seed_lookups') { $text = "USE [$Database];`r`n" + $text }
    $out = Join-Path $tmp "$f.sql"
    [IO.File]::WriteAllText($out, $text, (New-Object Text.UTF8Encoding $true))
    Write-Host "  $f"
    Invoke-Sql @('-i', $out) | Out-Null
}
Write-Host "Done. Set DB_DATABASE=$Database in .env, then: npm run smoke-test"
