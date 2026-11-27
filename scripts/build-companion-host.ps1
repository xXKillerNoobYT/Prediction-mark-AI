[CmdletBinding()]
param(
    [string]$RepoRoot = (Split-Path -Parent $PSScriptRoot),
    [string]$OutputDirectory
)
$ErrorActionPreference = 'Stop'
$sourceRoot = [IO.Path]::GetFullPath($RepoRoot)
if (-not [IO.Path]::IsPathRooted($RepoRoot) -or -not (Test-Path -LiteralPath $sourceRoot -PathType Container)) { throw 'HOST_BUILD_ROOT_INVALID' }
if (-not $OutputDirectory) { $OutputDirectory = Join-Path $sourceRoot '.test-artifacts/native-host-build' }
$buildDirectory = [IO.Path]::GetFullPath($OutputDirectory)
if (-not [IO.Path]::IsPathRooted($OutputDirectory) -or $buildDirectory -eq [IO.Path]::GetPathRoot($buildDirectory)) { throw 'HOST_BUILD_OUTPUT_INVALID' }
$hostSource = Join-Path $sourceRoot 'native/CompanionHost.cs'
if (-not (Test-Path -LiteralPath $hostSource -PathType Leaf)) { throw 'HOST_BUILD_SOURCE_MISSING' }
$compilerPath = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
if (-not (Test-Path -LiteralPath $compilerPath -PathType Leaf)) { throw 'HOST_COMPILER_UNAVAILABLE' }
foreach ($candidatePath in @($hostSource, $compilerPath)) {
    if (((Get-Item -LiteralPath $candidatePath).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'HOST_BUILD_PATH_UNVERIFIED' }
}
[IO.Directory]::CreateDirectory($buildDirectory) | Out-Null
$hostBinary = Join-Path $buildDirectory 'CompanionHost.exe'
& $compilerPath /nologo /target:exe /platform:anycpu /optimize+ /r:System.Management.dll /r:System.Web.Extensions.dll /out:$hostBinary $hostSource
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $hostBinary -PathType Leaf)) { throw 'HOST_BUILD_FAILED' }
$buildReceipt = [ordered]@{
    version = 1
    sourceSha256 = (Get-FileHash -LiteralPath $hostSource -Algorithm SHA256).Hash.ToLowerInvariant()
    binarySha256 = (Get-FileHash -LiteralPath $hostBinary -Algorithm SHA256).Hash.ToLowerInvariant()
    compilerSha256 = (Get-FileHash -LiteralPath $compilerPath -Algorithm SHA256).Hash.ToLowerInvariant()
}
[IO.File]::WriteAllText((Join-Path $buildDirectory 'build.json'), ($buildReceipt | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
Write-Output 'HOST_BUILD_READY'
