#requires -Version 5.1
<#
.SYNOPSIS
  Build a Windows release package for DB-Runbook in Full or Lite mode.

.DESCRIPTION
  Full: includes Node.js, production node_modules, built frontend and one-click
        launchers. The target machine does not need Node.js.
  Lite: includes source code, build output, package lock and launchers only.
        The target machine needs Node.js >=22.5 and npm; production dependencies
        are installed with npm --omit=dev on first launch or manually.
#>
[CmdletBinding()]
param(
  [ValidateSet('Full', 'Lite')]
  [string]$Mode = 'Full',
  [string]$OutputRoot = '',
  [string]$NodeExe = '',
  [switch]$UseInstalledNodeModules,
  [switch]$KeepStage
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.IO.Compression.FileSystem

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$projectRoot = [System.IO.Path]::GetFullPath((Join-Path $scriptDir '..'))
$packageJsonPath = Join-Path $projectRoot 'package.json'
$packageLockPath = Join-Path $projectRoot 'package-lock.json'

if (-not (Test-Path -LiteralPath $packageJsonPath -PathType Leaf)) {
  throw "package.json not found: $packageJsonPath"
}
if (-not (Test-Path -LiteralPath $packageLockPath -PathType Leaf)) {
  throw "package-lock.json not found: $packageLockPath"
}
$package = Get-Content -LiteralPath $packageJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
$version = [string]$package.version
if ([string]::IsNullOrWhiteSpace($version)) {
  throw 'package.json does not contain a valid version.'
}
$isLite = $Mode -eq 'Lite'
if ($isLite -and $UseInstalledNodeModules) {
  throw 'UseInstalledNodeModules is only valid in Full mode.'
}

if ([string]::IsNullOrWhiteSpace($OutputRoot)) {
  $OutputRoot = Join-Path $projectRoot 'release'
}
$OutputRoot = [System.IO.Path]::GetFullPath($OutputRoot)
New-Item -ItemType Directory -Path $OutputRoot -Force | Out-Null

if ([string]::IsNullOrWhiteSpace($NodeExe)) {
  $NodeExe = (Get-Command node.exe -ErrorAction Stop).Source
}
$NodeExe = [System.IO.Path]::GetFullPath($NodeExe)
if (-not (Test-Path -LiteralPath $NodeExe -PathType Leaf)) {
  throw "node.exe not found: $NodeExe"
}

$nodeVersion = (& $NodeExe -p 'process.versions.node').Trim()
$nodeArch = (& $NodeExe -p 'process.arch').Trim()
$nodePlatform = (& $NodeExe -p 'process.platform').Trim()
if ($nodePlatform -ne 'win32' -or $nodeArch -ne 'x64') {
  throw "The release must be built with Windows x64 Node.js; found $nodePlatform/$nodeArch."
}

$releaseName = if ($isLite) { "db-runbook-$version-lite" } else { "db-runbook-$version-win-x64" }
$stageRoot = [System.IO.Path]::GetFullPath((Join-Path $projectRoot '.package'))
$bundleRoot = Join-Path $stageRoot 'bundle'
$releaseRoot = Join-Path $bundleRoot $releaseName
$stagePrefix = $stageRoot.TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
if (-not $releaseRoot.StartsWith($stagePrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
  throw "Unsafe staging path: $releaseRoot"
}

$zipPath = Join-Path $OutputRoot "$releaseName.zip"
$shaPath = Join-Path $OutputRoot "$releaseName.sha256.txt"
$npmCmd = (Get-Command npm.cmd -ErrorAction Stop).Source

function Write-Step([string]$Message) {
  Write-Host ''
  Write-Host "==> $Message" -ForegroundColor Cyan
}

function Copy-Required([string]$Source, [string]$Destination) {
  if (-not (Test-Path -LiteralPath $Source)) {
    throw "Required path not found: $Source"
  }
  Copy-Item -LiteralPath $Source -Destination $Destination -Recurse -Force
}

function Get-Sha256([string]$Path) {
  $stream = [System.IO.File]::OpenRead($Path)
  try {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
      return ([System.BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '')
    }
    finally {
      $sha.Dispose()
    }
  }
  finally {
    $stream.Dispose()
  }
}

try {
  Write-Step "Preparing staging directory ($releaseName, $Mode)"
  if (Test-Path -LiteralPath $stageRoot) {
    $resolvedStageRoot = [System.IO.Path]::GetFullPath($stageRoot)
    $projectPrefix = [System.IO.Path]::GetFullPath($projectRoot).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
    if (-not $resolvedStageRoot.StartsWith($projectPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
      throw "Refusing to clean staging directory outside the project: $resolvedStageRoot"
    }
    Remove-Item -LiteralPath $resolvedStageRoot -Recurse -Force
  }
  New-Item -ItemType Directory -Path $releaseRoot -Force | Out-Null

  Write-Step 'Building the Vue frontend'
  Push-Location $projectRoot
  try {
    & $npmCmd run build
    if ($LASTEXITCODE -ne 0) {
      throw "Frontend build failed with exit code $LASTEXITCODE."
    }
  }
  finally {
    Pop-Location
  }

  Write-Step 'Copying application files'
  Copy-Required (Join-Path $projectRoot 'server') (Join-Path $releaseRoot 'server')
  Copy-Required (Join-Path $projectRoot 'scripts') (Join-Path $releaseRoot 'scripts')
  Copy-Required $packageJsonPath (Join-Path $releaseRoot 'package.json')
  Copy-Required $packageLockPath (Join-Path $releaseRoot 'package-lock.json')
  Copy-Required (Join-Path $projectRoot 'README.md') (Join-Path $releaseRoot 'README.md')
  if ($isLite) {
    Copy-Required (Join-Path $projectRoot 'web') (Join-Path $releaseRoot 'web')
    Copy-Required (Join-Path $projectRoot 'test') (Join-Path $releaseRoot 'test')
    Copy-Required (Join-Path $projectRoot '.gitignore') (Join-Path $releaseRoot '.gitignore')
  }
  else {
    New-Item -ItemType Directory -Path (Join-Path $releaseRoot 'web') -Force | Out-Null
    Copy-Required (Join-Path $projectRoot 'web\dist') (Join-Path $releaseRoot 'web\dist')
  }
  New-Item -ItemType Directory -Path (Join-Path $releaseRoot 'data') -Force | Out-Null
  Set-Content -LiteralPath (Join-Path $releaseRoot 'data\.keep') -Value '' -Encoding ASCII

  $releaseTemplates = if ($isLite) {
    Join-Path $projectRoot 'scripts\release\lite'
  }
  else {
    Join-Path $projectRoot 'scripts\release'
  }
  Copy-Required (Join-Path $releaseTemplates 'start.bat') (Join-Path $releaseRoot 'start.bat')
  Copy-Required (Join-Path $releaseTemplates 'stop.bat') (Join-Path $releaseRoot 'stop.bat')
  Copy-Required (Join-Path $releaseTemplates 'status.bat') (Join-Path $releaseRoot 'status.bat')
  Copy-Required (Join-Path $releaseTemplates 'start.vbs') (Join-Path $releaseRoot 'start.vbs')
  Copy-Required (Join-Path $projectRoot 'scripts\release\env.example') (Join-Path $releaseRoot '.env.example')
  $readmeTemplate = if ($isLite) { 'README-轻量版.txt' } else { 'README-便携版.txt' }
  Copy-Required (Join-Path $releaseTemplates $readmeTemplate) (Join-Path $releaseRoot $readmeTemplate)
  Copy-Required (Join-Path $releaseTemplates '启动 DB-Runbook.bat') (Join-Path $releaseRoot '启动 DB-Runbook.bat')
  Copy-Required (Join-Path $releaseTemplates '停止 DB-Runbook.bat') (Join-Path $releaseRoot '停止 DB-Runbook.bat')

  $webIndex = Join-Path $releaseRoot 'web\dist\index.html'
  if (-not (Test-Path -LiteralPath $webIndex -PathType Leaf)) {
    throw 'Packaging check failed: web/dist/index.html is missing.'
  }

  if ($isLite) {
    Write-Step 'Validating Lite package layout'
    if (Test-Path -LiteralPath (Join-Path $releaseRoot 'node_modules')) {
      throw 'Lite package must not contain node_modules.'
    }
    if (Test-Path -LiteralPath (Join-Path $releaseRoot 'runtime')) {
      throw 'Lite package must not contain a bundled runtime.'
    }
    foreach ($required in @('start.bat', 'start.vbs', 'stop.bat', 'status.bat', 'package.json', 'package-lock.json')) {
      if (-not (Test-Path -LiteralPath (Join-Path $releaseRoot $required))) {
        throw "Lite package check failed: $required is missing."
      }
    }
  }
  else {
    $runtimeRoot = Join-Path $releaseRoot 'runtime'
    New-Item -ItemType Directory -Path $runtimeRoot -Force | Out-Null
    Copy-Required $NodeExe (Join-Path $runtimeRoot 'node.exe')

    $licensePath = Join-Path $runtimeRoot 'NODEJS-LICENSE.txt'
    $licenseUrl = "https://raw.githubusercontent.com/nodejs/node/v$nodeVersion/LICENSE"
    try {
      Invoke-WebRequest -UseBasicParsing -Uri $licenseUrl -OutFile $licensePath -TimeoutSec 30
    }
    catch {
      $licenseLines = @(
        "Node.js v$nodeVersion is distributed under the Node.js license.",
        "See https://github.com/nodejs/node/blob/v$nodeVersion/LICENSE"
      )
      Set-Content -LiteralPath $licensePath -Value $licenseLines -Encoding UTF8
    }

    Write-Step 'Installing production dependencies'
    if ($UseInstalledNodeModules) {
      Copy-Required (Join-Path $projectRoot 'node_modules') (Join-Path $releaseRoot 'node_modules')
    }
    else {
      Push-Location $releaseRoot
      try {
        & $npmCmd ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error
        if ($LASTEXITCODE -ne 0) {
          throw "Production dependency install failed with exit code $LASTEXITCODE."
        }
      }
      finally {
        Pop-Location
      }
    }

    $expressEntry = Join-Path $releaseRoot 'node_modules\express\package.json'
    if (-not (Test-Path -LiteralPath $expressEntry -PathType Leaf)) {
      throw 'Packaging check failed: express is missing from node_modules.'
    }

    Write-Step 'Validating packaged dependencies'
    Push-Location $releaseRoot
    try {
      & (Join-Path $runtimeRoot 'node.exe') --input-type=module -e "await Promise.all(['busboy','express','mongodb','mssql','mysql2','node-cron','oracledb','pg'].map((name) => import(name))); console.log('packaged dependencies: OK');"
      if ($LASTEXITCODE -ne 0) {
        throw "Packaged dependency validation failed with exit code $LASTEXITCODE."
      }
    }
    finally {
      Pop-Location
    }
  }

  Write-Step 'Creating ZIP archive'
  if (Test-Path -LiteralPath $zipPath) {
    Remove-Item -LiteralPath $zipPath -Force
  }
  if (Test-Path -LiteralPath $shaPath) {
    Remove-Item -LiteralPath $shaPath -Force
  }
  [System.IO.Compression.ZipFile]::CreateFromDirectory(
    $bundleRoot,
    $zipPath,
    [System.IO.Compression.CompressionLevel]::Optimal,
    $false
  )

  $hash = Get-Sha256 $zipPath
  $zipItem = Get-Item -LiteralPath $zipPath
  Set-Content -LiteralPath $shaPath -Value "$hash  $($zipItem.Name)" -Encoding ASCII

  Write-Host ''
  Write-Host 'Package created successfully.' -ForegroundColor Green
  Write-Host "  MODE: $Mode"
  Write-Host "  ZIP : $zipPath"
  Write-Host "  SIZE: $([math]::Round($zipItem.Length / 1MB, 2)) MB"
  Write-Host "  SHA : $hash"
  Write-Host "  SUM : $shaPath"
}
finally {
  if (-not $KeepStage -and (Test-Path -LiteralPath $stageRoot)) {
    $resolvedStageRoot = [System.IO.Path]::GetFullPath($stageRoot)
    $projectPrefix = [System.IO.Path]::GetFullPath($projectRoot).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
    if ($resolvedStageRoot.StartsWith($projectPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
      Remove-Item -LiteralPath $resolvedStageRoot -Recurse -Force
    }
  }
  elseif ($KeepStage) {
    Write-Host "Staging files kept at: $releaseRoot"
  }
}
