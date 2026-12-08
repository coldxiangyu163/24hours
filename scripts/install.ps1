<#
.SYNOPSIS
Download and verify a 24hours GitHub Release package for Windows.

.DESCRIPTION
Aligns with electron-builder.yml and .github/workflows/release.yml artifact naming:
  - Windows installer: 24hours-<ver>-win-x64.exe
  - Windows archive:   24hours-<ver>-win-x64.zip
  - Checksums:         SHA256SUMS.txt

.EXAMPLE
.\scripts\install.ps1 -Version 0.1.0 -DryRun

.EXAMPLE
.\scripts\install.ps1 -Repo coldxiangyu163/24hours -Version v0.1.0 -Format zip -DryRun
#>
[CmdletBinding()]
param(
  [string]$Version = $(if ($env:TWENTYFOUR_VERSION) { $env:TWENTYFOUR_VERSION } else { 'latest' }),
  [string]$Repo = $(if ($env:TWENTYFOUR_REPO) { $env:TWENTYFOUR_REPO } else { 'coldxiangyu163/24hours' }),
  [string]$Format = $(if ($env:TWENTYFOUR_FORMAT) { $env:TWENTYFOUR_FORMAT } else { 'exe' }),
  [string]$InstallDir = $(if ($env:TWENTYFOUR_INSTALL_DIR) { $env:TWENTYFOUR_INSTALL_DIR } else { '' }),
  [string]$Arch = $(if ($env:TWENTYFOUR_INSTALL_ARCH) { $env:TWENTYFOUR_INSTALL_ARCH } else { '' }),
  [switch]$DryRun,
  [switch]$NoVerify,
  [switch]$Help
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Show-Usage {
  @'
Usage: install.ps1 [OPTIONS]

Download and verify a 24hours GitHub Release package for Windows.

Options:
  -Version <ver|latest>   Release version (e.g. 0.1.0, v0.1.0, or latest; default: latest)
  -Repo <owner/repo>      GitHub repository slug (default: $env:TWENTYFOUR_REPO or coldxiangyu163/24hours)
  -Format <exe|nsis|zip>  Package format: exe (NSIS installer) or zip (portable archive)
  -InstallDir <dir>       Target download directory (default: ~/Downloads)
  -Arch <x64>             Override detected architecture (or env TWENTYFOUR_INSTALL_ARCH)
  -DryRun                 Print resolved asset & URLs without network requests or file writes
  -NoVerify               Skip SHA-256 verification against SHA256SUMS.txt
  -Help                   Show this help message
'@ | Write-Output
}

if ($Help) {
  Show-Usage
  exit 0
}

function Resolve-NormalizedRepo {
  param([string]$Slug)
  if ($Slug -notmatch '^[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9._-]+$' -or $Slug.Contains('..') -or $Slug.EndsWith('/.')) {
    throw "Invalid -Repo '$Slug'. Expected GitHub '<owner>/<repo>' format."
  }
  return $Slug
}

function Test-ValidVersion {
  param([string]$RawVersion)
  if ($RawVersion -eq 'latest') {
    return
  }
  if ($RawVersion -notmatch '^v?[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$') {
    throw "Invalid -Version '$RawVersion'. Expected 'latest' or semver (e.g. 0.1.0 or v0.1.0)."
  }
}

function Resolve-NormalizedArch {
  param([string]$RawArch)
  $candidate = $RawArch
  if ([string]::IsNullOrWhiteSpace($candidate)) {
    if ($env:PROCESSOR_ARCHITECTURE) {
      $candidate = $env:PROCESSOR_ARCHITECTURE
    } else {
      try {
        $candidate = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
      } catch {
        $candidate = 'x64'
      }
    }
  }

  switch ($candidate.Trim().ToLowerInvariant()) {
    'amd64' { return 'x64' }
    'x64' { return 'x64' }
    'x86_64' { return 'x64' }
    default {
      throw "Unsupported Windows architecture '$candidate'. Published Windows releases currently target win-x64 (on ARM64 Windows, pass -Arch x64 to download the x64 package)."
    }
  }
}

function Resolve-NormalizedFormat {
  param([string]$RawFormat)
  switch ($RawFormat.Trim().ToLowerInvariant()) {
    'exe' { return 'exe' }
    'nsis' { return 'exe' }
    'zip' { return 'zip' }
    default {
      throw "Unsupported Windows format '$RawFormat'. Supported formats: exe (or nsis), zip."
    }
  }
}

function Resolve-DefaultInstallDir {
  param([string]$RawDir)
  if (-not [string]::IsNullOrWhiteSpace($RawDir)) {
    return $RawDir
  }
  $homeBase = if ($env:USERPROFILE) { $env:USERPROFILE } elseif ($HOME) { $HOME } else { '.' }
  return (Join-Path $homeBase 'Downloads')
}

function Resolve-LatestTag {
  param([string]$RepoSlug)
  $apiUrl = "https://api.github.com/repos/$RepoSlug/releases/latest"
  $headers = @{ Accept = 'application/vnd.github+json' }
  $release = Invoke-RestMethod -Uri $apiUrl -Headers $headers
  if (-not $release -or [string]::IsNullOrWhiteSpace($release.tag_name)) {
    throw "Could not determine latest release tag from GitHub Releases for $RepoSlug."
  }
  return [string]$release.tag_name
}

function Test-AssetChecksum {
  param(
    [string]$ChecksumsPath,
    [string]$AssetName,
    [string]$AssetPath
  )
  $expected = $null
  foreach ($line in Get-Content -Path $ChecksumsPath) {
    $trimmed = $line.Trim()
    if ([string]::IsNullOrWhiteSpace($trimmed)) { continue }
    if ($trimmed -match '^([A-Fa-f0-9]{64})\s+\*?(.+)$') {
      if ($Matches[2].Trim() -eq $AssetName) {
        $expected = $Matches[1].ToLowerInvariant()
        break
      }
    }
  }
  if (-not $expected) {
    throw "Asset '$AssetName' not found in SHA256SUMS.txt."
  }
  $actual = (Get-FileHash -Path $AssetPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne $expected) {
    throw "SHA-256 checksum mismatch for $AssetName (expected $expected, got $actual)."
  }
}

$NormalizedRepo = Resolve-NormalizedRepo -Slug $Repo
Test-ValidVersion -RawVersion $Version
$NormalizedArch = Resolve-NormalizedArch -RawArch $Arch
$NormalizedFormat = Resolve-NormalizedFormat -RawFormat $Format
$TargetInstallDir = Resolve-DefaultInstallDir -RawDir $InstallDir
$VerifyFlag = if ($NoVerify) { 0 } else { 1 }

if ($DryRun) {
  if ($Version -eq 'latest') {
    $Tag = 'latest'
    $ResolvedVersion = '<latest>'
    $AssetName = "24hours-<version>-win-$NormalizedArch.$NormalizedFormat"
    $DownloadUrl = "https://github.com/$NormalizedRepo/releases/download/<tag>/$AssetName"
    $ChecksumsUrl = "https://github.com/$NormalizedRepo/releases/latest/download/SHA256SUMS.txt"
    $ReleaseApiUrl = "https://api.github.com/repos/$NormalizedRepo/releases/latest"
  } else {
    $ResolvedVersion = $Version -replace '^v', ''
    $Tag = "v$ResolvedVersion"
    $AssetName = "24hours-$ResolvedVersion-win-$NormalizedArch.$NormalizedFormat"
    $DownloadUrl = "https://github.com/$NormalizedRepo/releases/download/$Tag/$AssetName"
    $ChecksumsUrl = "https://github.com/$NormalizedRepo/releases/download/$Tag/SHA256SUMS.txt"
    $ReleaseApiUrl = ''
  }

  Write-Output 'DRY_RUN=true'
  Write-Output "REPO=$NormalizedRepo"
  Write-Output 'OS=win'
  Write-Output "ARCH=$NormalizedArch"
  Write-Output "FORMAT=$NormalizedFormat"
  Write-Output "TAG=$Tag"
  Write-Output "VERSION=$ResolvedVersion"
  Write-Output "ASSET=$AssetName"
  Write-Output "DOWNLOAD_URL=$DownloadUrl"
  Write-Output "CHECKSUMS_URL=$ChecksumsUrl"
  if ($ReleaseApiUrl) {
    Write-Output "RELEASE_API_URL=$ReleaseApiUrl"
  }
  Write-Output "VERIFY_CHECKSUM=$VerifyFlag"
  Write-Output "INSTALL_DIR=$TargetInstallDir"
  exit 0
}

if ($PSVersionTable.PSVersion.Major -lt 6) {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
}

if ($Version -eq 'latest') {
  $ResolvedTag = Resolve-LatestTag -RepoSlug $NormalizedRepo
  Test-ValidVersion -RawVersion $ResolvedTag
  $ResolvedVersion = $ResolvedTag -replace '^v', ''
  $Tag = "v$ResolvedVersion"
} else {
  $ResolvedVersion = $Version -replace '^v', ''
  $Tag = "v$ResolvedVersion"
}

$AssetName = "24hours-$ResolvedVersion-win-$NormalizedArch.$NormalizedFormat"
$DownloadUrl = "https://github.com/$NormalizedRepo/releases/download/$Tag/$AssetName"
$ChecksumsUrl = "https://github.com/$NormalizedRepo/releases/download/$Tag/SHA256SUMS.txt"

$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("24hours-install-" + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $TempDir -Force | Out-Null

try {
  $AssetTemp = Join-Path $TempDir $AssetName
  Write-Output "Downloading $DownloadUrl ..."
  Invoke-WebRequest -Uri $DownloadUrl -OutFile $AssetTemp -UseBasicParsing

  if (-not $NoVerify) {
    $ChecksumsTemp = Join-Path $TempDir 'SHA256SUMS.txt'
    Write-Output "Downloading $ChecksumsUrl ..."
    Invoke-WebRequest -Uri $ChecksumsUrl -OutFile $ChecksumsTemp -UseBasicParsing
    Test-AssetChecksum -ChecksumsPath $ChecksumsTemp -AssetName $AssetName -AssetPath $AssetTemp
    Write-Output "SHA-256 verified for $AssetName."
  }

  New-Item -ItemType Directory -Path $TargetInstallDir -Force | Out-Null
  $DestPath = Join-Path $TargetInstallDir $AssetName
  Move-Item -Path $AssetTemp -Destination $DestPath -Force

  Write-Output "Downloaded Windows package to $DestPath"
  if ($NormalizedFormat -eq 'exe') {
    Write-Output "Run the installer with: Start-Process `"$DestPath`""
  } else {
    Write-Output "Extract the portable archive with: Expand-Archive -Path `"$DestPath`" -DestinationPath `"$TargetInstallDir\24hours`" -Force"
  }
} finally {
  if (Test-Path $TempDir) {
    Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
