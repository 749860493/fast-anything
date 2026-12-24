#requires -Version 7.4
# Dot-source in a disposable PowerShell session. Network access is opt-in.
param([switch]$Fetch, [string]$Blender = 'C:\Program Files\Blender Foundation\Blender 5.3\blender.exe')
$ErrorActionPreference = 'Stop'
if (!(Test-Path -LiteralPath $Blender -PathType Leaf)) { throw "Cannot find Blender at $Blender" }
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..\..')).Path
$lab = Join-Path $repo 'target/feats/blender-lab'
$project = Join-Path $lab 'project'
foreach ($name in 'assets', 'project', 'tmp', 'cache', 'config', 'data') {
    [void][IO.Directory]::CreateDirectory((Join-Path $lab $name))
}

$archive = Join-Path $lab 'assets/classroom.zip'
if (!(Test-Path -LiteralPath $archive)) {
    if (!$Fetch) { throw 'Place classroom.zip under assets or opt in to the official download with -Fetch.' }
    $url = 'https://download.blender.org/demo/test/classroom.zip'
    curl.exe --fail --silent --show-error --proto '=https' --max-filesize 76000000 --max-time 120 --output "$archive.part" $url
    if ($LASTEXITCODE -ne 0) { throw 'Could not download Classroom.' }
    if ((Get-FileHash "$archive.part").Hash -ne '0F0ECC58D45F12B2F4272A53E2D8E69135518E16E956B118F10C20D8DCFDF5E6') {
        throw 'Unexpected Classroom download.'
    }
    [IO.File]::Move("$archive.part", $archive)
}
if ((Get-FileHash $archive).Hash -ne '0F0ECC58D45F12B2F4272A53E2D8E69135518E16E956B118F10C20D8DCFDF5E6') {
    throw 'Unexpected Classroom archive.'
}
$assets = Split-Path $archive
if (!(Test-Path -LiteralPath (Join-Path $assets 'classroom'))) {
    [IO.Compression.ZipFile]::ExtractToDirectory($archive, $assets)
}
# Check linked assets and textures against the pinned archive before any measurements.
$zip = [IO.Compression.ZipFile]::OpenRead($archive)
try {
    foreach ($entry in $zip.Entries) {
        if (!$entry.Name) { continue }
        $inputFile = $entry.Open()
        try { $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($inputFile)) }
        finally { $inputFile.Dispose() }
        if ($hash -ne (Get-FileHash -LiteralPath (Join-Path $assets $entry.FullName)).Hash) {
            throw "Changed Classroom input $($entry.FullName)"
        }
    }
} finally { $zip.Dispose() }

$env:FA_BLENDER_SCENE = Join-Path $assets 'classroom/classroom.blend'
$env:PATH = "$(Split-Path $Blender);$env:PATH"
$env:FAST_ANYTHING_HOME = Join-Path $lab 'home'
$env:TEMP = $env:TMP = Join-Path $lab 'tmp'
$env:BLENDER_USER_CONFIG = Join-Path $lab 'config'
$env:BLENDER_USER_RESOURCES = $env:BLENDER_USER_DATAFILES = Join-Path $lab 'data'
$env:BLENDER_USER_SCRIPTS = $env:BLENDER_USER_EXTENSIONS = Join-Path $lab 'data'
$env:BLENDER_USER_CACHE = $env:CUDA_CACHE_PATH = $env:OPTIX_CACHE_PATH = Join-Path $lab 'cache'
$env:PYTHONDONTWRITEBYTECODE = '1'
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'render.py'), (Join-Path $PSScriptRoot 'fast.toml') -Destination $project
Write-Output "Verified Classroom. Ready for offline runs in $project."
