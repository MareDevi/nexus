# Run from the checkout with the pinned x64 libmpv runtime on this process's PATH.
param([ValidateSet('run', 'check', 'build')][string]$Task = 'run')

$ErrorActionPreference = 'Stop'
# mise may inherit a different PowerShell edition's module path.
$env:PSModulePath = "$PSHOME\Modules;$env:PSModulePath"
$root = (Resolve-Path "$PSScriptRoot/..").Path
$cache = Join-Path $root '.nsh/libmpv-0.42.0'
$archive = "$cache.zip"
$sha256 = '8e5f77430efc53ef175804ba6618527e3af0448a0dcabf04d3cc72659d1a6fce'
$url = 'https://github.com/mpv-player/mpv/releases/download/v0.42.0/libmpv-v0.42.0-x86_64-w64-mingw32-lgpl.zip'
New-Item -ItemType Directory -Force -Path $cache | Out-Null
if (!(Test-Path -LiteralPath $archive)) {
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $archive
}
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $sha256) {
    throw "Unexpected libmpv 0.42.0 checksum in $archive"
}
$dll = Join-Path $cache 'libmpv-2.dll'
$dllHash = '94fb87247732c59915cd59808bc582e843a71c22214b7b6c1e5563aa8149cef4'
if (!(Test-Path -LiteralPath $dll) -or (Get-FileHash -LiteralPath $dll).Hash -ne $dllHash) {
    Expand-Archive -LiteralPath $archive -DestinationPath $cache -Force
}
$oldPath = $env:PATH
$oldDebug = $env:CARGO_PROFILE_DEV_DEBUG
Push-Location $root
try {
    if (!$oldDebug) { $env:CARGO_PROFILE_DEV_DEBUG = '0' }
    $env:PATH = "$cache;$oldPath"
    & nsh $Task @args
    if ($LASTEXITCODE) { throw "nsh $Task failed ($LASTEXITCODE)" }
} finally {
    Pop-Location
    $env:PATH = $oldPath
    $env:CARGO_PROFILE_DEV_DEBUG = $oldDebug
}
