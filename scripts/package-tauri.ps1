#requires -Version 5.1
$ErrorActionPreference = 'Stop'

$root = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$npmCmd = (Get-Command npm.cmd -ErrorAction Stop).Source
$tauriCmd = Join-Path $root 'node_modules\.bin\tauri.cmd'
if (-not (Test-Path -LiteralPath $tauriCmd -PathType Leaf)) {
  throw "Tauri CLI not found: $tauriCmd (run npm install first)"
}

Push-Location $root
try {
  Write-Host ''
  Write-Host '==> Building the Vue frontend' -ForegroundColor Cyan
  & $npmCmd run build
  if ($LASTEXITCODE -ne 0) { throw "Frontend build failed with exit code $LASTEXITCODE." }

  Write-Host ''
  Write-Host '==> Building Tauri WebView2 application' -ForegroundColor Cyan
  & $tauriCmd build --bundles nsis
  if ($LASTEXITCODE -ne 0) { throw "Tauri build failed with exit code $LASTEXITCODE." }
}
finally {
  Pop-Location
}

$version = (Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
$output = Join-Path $root 'release\desktop'
$bundleDir = Join-Path $root 'src-tauri\target\release\bundle\nsis'
$installer = Get-ChildItem -LiteralPath $bundleDir -Filter '*setup.exe' -File | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $installer) { throw "Tauri NSIS installer not found in $bundleDir" }
New-Item -ItemType Directory -Path $output -Force | Out-Null
$installerTarget = Join-Path $output "db-runbook-$version-desktop-x64.exe"
Copy-Item -LiteralPath $installer.FullName -Destination $installerTarget -Force

$releaseRoot = Join-Path $root 'src-tauri\target\release'
$portableExe = Join-Path $releaseRoot 'db-runbook-tauri.exe'
$portableNode = Join-Path $releaseRoot 'node.exe'
$portableApp = Join-Path $releaseRoot 'app'
if (-not (Test-Path -LiteralPath $portableExe) -or -not (Test-Path -LiteralPath $portableNode) -or -not (Test-Path -LiteralPath $portableApp)) {
  throw 'Portable runtime files are incomplete in src-tauri\target\release.'
}

$stage = Join-Path $output "db-runbook-$version-desktop-portable-x64"
if (Test-Path -LiteralPath $stage) {
  $resolvedStage = [System.IO.Path]::GetFullPath($stage)
  $resolvedOutput = [System.IO.Path]::GetFullPath($output).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  if (-not $resolvedStage.StartsWith($resolvedOutput, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Unsafe portable staging path: $resolvedStage"
  }
  Remove-Item -LiteralPath $resolvedStage -Recurse -Force
}
New-Item -ItemType Directory -Path $stage -Force | Out-Null
Copy-Item -LiteralPath $portableExe -Destination (Join-Path $stage 'DB-Runbook.exe') -Force
Copy-Item -LiteralPath $portableNode -Destination (Join-Path $stage 'node.exe') -Force
Copy-Item -LiteralPath $portableApp -Destination (Join-Path $stage 'app') -Recurse -Force

$zipPath = Join-Path $output "db-runbook-$version-desktop-x64.zip"
if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory(
  $stage,
  $zipPath,
  [System.IO.Compression.CompressionLevel]::Optimal,
  $false
)
Remove-Item -LiteralPath $stage -Recurse -Force

Write-Host ''
Write-Host 'Tauri desktop package created successfully.' -ForegroundColor Green
Write-Host "  INSTALLER: $installerTarget"
Write-Host "  PORTABLE : $zipPath"
Write-Host "  OUTPUT   : $output"
