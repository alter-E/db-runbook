#requires -Version 5.1
$ErrorActionPreference = 'Stop'

$root = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
if (-not $env:ELECTRON_MIRROR) {
  $env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
}
if (-not $env:ELECTRON_BUILDER_BINARIES_MIRROR) {
  $env:ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/'
}

$npmCmd = (Get-Command npm.cmd -ErrorAction Stop).Source
$builderCmd = Join-Path $root 'node_modules\.bin\electron-builder.cmd'
if (-not (Test-Path -LiteralPath $builderCmd -PathType Leaf)) {
  throw "electron-builder not found: $builderCmd (run npm install first)"
}

Push-Location $root
try {
  Write-Host ''
  Write-Host '==> Building the Vue frontend' -ForegroundColor Cyan
  & $npmCmd run build
  if ($LASTEXITCODE -ne 0) { throw "Frontend build failed with exit code $LASTEXITCODE." }

  Write-Host ''
  Write-Host '==> Building Electron installer and portable package' -ForegroundColor Cyan
  & $builderCmd --win --x64 --config electron-builder.yml
  if ($LASTEXITCODE -ne 0) { throw "Electron packaging failed with exit code $LASTEXITCODE." }
}
finally {
  Pop-Location
}

Write-Host ''
Write-Host 'Desktop package created successfully.' -ForegroundColor Green
Write-Host "  OUTPUT: $(Join-Path $root 'release\desktop')"
