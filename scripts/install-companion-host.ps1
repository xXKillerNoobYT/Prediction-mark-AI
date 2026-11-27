[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$ExtensionId,
    [string]$RepoRoot = (Split-Path -Parent $PSScriptRoot),
    [string]$NodePath = (Get-Command node -ErrorAction Stop).Source,
    [switch]$Apply
)
$ErrorActionPreference = 'Stop'
$hostName = 'com.predictionmarketai.companion'
if ($ExtensionId -cnotmatch '^[a-p]{32}$') { throw 'HOST_EXTENSION_ID_INVALID' }
function Resolve-PlainPath([string]$Value) {
    if (-not [IO.Path]::IsPathRooted($Value) -or $Value.StartsWith('\\') -or $Value.Contains('"')) { throw 'HOST_PATH_INVALID' }
    $resolved = [IO.Path]::GetFullPath($Value).TrimEnd([IO.Path]::DirectorySeparatorChar)
    if (-not $resolved.Equals($Value.TrimEnd([IO.Path]::DirectorySeparatorChar), [StringComparison]::OrdinalIgnoreCase)) { throw 'HOST_PATH_INVALID' }
    for ($part = $resolved; $part; $part = [IO.Path]::GetDirectoryName($part)) {
        if ((Test-Path -LiteralPath $part) -and (((Get-Item -LiteralPath $part -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)) { throw 'HOST_PATH_UNVERIFIED' }
    }
    return $resolved
}
$sourceRoot = Resolve-PlainPath $RepoRoot
$nodeExecutable = Resolve-PlainPath $NodePath
if (-not (Test-Path -LiteralPath $sourceRoot -PathType Container) -or -not (Test-Path -LiteralPath $nodeExecutable -PathType Leaf)) { throw 'HOST_DEPENDENCY_MISSING' }
$localData = Resolve-PlainPath ([Environment]::GetFolderPath('LocalApplicationData'))
$installationDirectory = Resolve-PlainPath (Join-Path $localData 'PredictionMarketAI/NativeHost')
$manifestPath = Join-Path $installationDirectory 'com.predictionmarketai.companion.json'
$configPath = Join-Path $installationDirectory 'host-config.json'
$binaryPath = Join-Path $installationDirectory 'CompanionHost.exe'
$maintenancePath = Join-Path $installationDirectory 'maintenance.json'
$registryPath = 'Software\Microsoft\Edge\NativeMessagingHosts\com.predictionmarketai.companion'
$buildDirectory = Join-Path $sourceRoot '.test-artifacts/native-host-build'
$buildBinary = Join-Path $buildDirectory 'CompanionHost.exe'
$buildReceiptPath = Join-Path $buildDirectory 'build.json'
if (-not (Test-Path -LiteralPath $buildBinary -PathType Leaf) -or -not (Test-Path -LiteralPath $buildReceiptPath -PathType Leaf)) { throw 'HOST_BUILD_REQUIRED' }
$build = Get-Content -LiteralPath $buildReceiptPath -Raw | ConvertFrom-Json
if (($build.version -isnot [int] -and $build.version -isnot [long]) -or $build.version -ne 1 -or $build.sourceSha256 -cne (Get-FileHash -LiteralPath (Join-Path $sourceRoot 'native/CompanionHost.cs') -Algorithm SHA256).Hash.ToLowerInvariant() -or $build.binarySha256 -cne (Get-FileHash -LiteralPath $buildBinary -Algorithm SHA256).Hash.ToLowerInvariant()) { throw 'HOST_BUILD_UNVERIFIED' }
$hostSourceText = Get-Content -LiteralPath (Join-Path $sourceRoot 'native/CompanionHost.cs') -Raw
$sourceArrayMatch = [regex]::Match($hostSourceText, 'private static readonly string\[\] SourceFiles = \{(?<files>[\s\S]*?)\};')
if (-not $sourceArrayMatch.Success) { throw 'HOST_SOURCE_ALLOWLIST_UNAVAILABLE' }
[string[]]$sourceFiles = @([regex]::Matches($sourceArrayMatch.Groups['files'].Value, '"(?<path>[a-zA-Z0-9_./-]+)"') | ForEach-Object { $_.Groups['path'].Value })
[Array]::Sort($sourceFiles, [StringComparer]::Ordinal)
if ($sourceFiles.Count -lt 50 -or @($sourceFiles | Select-Object -Unique).Count -ne $sourceFiles.Count -or $sourceFiles -notcontains 'extension/companion-startup.js' -or $sourceFiles -notcontains 'companion/server.cjs') { throw 'HOST_SOURCE_ALLOWLIST_INVALID' }
$sourceRows = @()
$sourceMaterial = [Text.StringBuilder]::new()
foreach ($relative in $sourceFiles) {
    if ($relative -cmatch '(^/|\.\.|\\|[^a-zA-Z0-9_./-])') { throw 'HOST_SOURCE_ALLOWLIST_INVALID' }
    $sourceFile = Resolve-PlainPath (Join-Path $sourceRoot $relative)
    if (-not (Test-Path -LiteralPath $sourceFile -PathType Leaf)) { throw 'HOST_SOURCE_MISSING' }
    $digest = (Get-FileHash -LiteralPath $sourceFile -Algorithm SHA256).Hash.ToLowerInvariant()
    $sourceRows += [ordered]@{ path = $relative; sha256 = $digest }
    [void]$sourceMaterial.Append($relative).Append(' ').Append($digest).Append("`n")
}
$sha = [Security.Cryptography.SHA256]::Create()
try { $sourceHash = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($sourceMaterial.ToString()))).Replace('-', '').ToLowerInvariant() }
finally { $sha.Dispose() }
$currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$config = [ordered]@{ v = 1; extensionId = $ExtensionId; ownerSid = $currentSid; repoRoot = $sourceRoot; nodePath = $nodeExecutable; nodeSha256 = (Get-FileHash -LiteralPath $nodeExecutable -Algorithm SHA256).Hash.ToLowerInvariant(); port = 8765; sourceHash = $sourceHash; sourceFiles = $sourceRows }
$manifest = [ordered]@{ name = $hostName; description = 'Fixed BTC observer companion startup'; path = $binaryPath; type = 'stdio'; allowed_origins = @("chrome-extension://$ExtensionId/") }
function Confirm-HostRegistration {
    foreach ($view in @([Microsoft.Win32.RegistryView]::Registry32, [Microsoft.Win32.RegistryView]::Registry64)) {
        $registryBase = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, $view)
        try {
            $existingKey = $registryBase.OpenSubKey($registryPath, $false)
            try {
                if ($existingKey) {
                    if ($existingKey.GetValueKind('') -ne [Microsoft.Win32.RegistryValueKind]::String) { throw 'HOST_REGISTRATION_UNVERIFIED' }
                    if ($existingKey.GetValue('', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) -cne $manifestPath) { throw 'HOST_REGISTRATION_CONFLICT' }
                    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf) -or -not (Test-Path -LiteralPath $configPath -PathType Leaf) -or -not (Test-Path -LiteralPath $binaryPath -PathType Leaf)) { throw 'HOST_REGISTRATION_UNVERIFIED' }
                    $existingManifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
                    $manifestFields = @($existingManifest.PSObject.Properties.Name | Sort-Object)
                    if (($manifestFields -join ',') -cne 'allowed_origins,description,name,path,type' -or $existingManifest.name -cne $hostName -or $existingManifest.path -cne $binaryPath -or $existingManifest.type -cne 'stdio' -or @($existingManifest.allowed_origins).Count -ne 1 -or $existingManifest.allowed_origins[0] -cne "chrome-extension://$ExtensionId/") { throw 'HOST_REGISTRATION_UNVERIFIED' }
                }
            } finally { if ($existingKey) { $existingKey.Dispose() } }
        } finally { $registryBase.Dispose() }
    }
}
Confirm-HostRegistration
if ((Test-Path -LiteralPath $installationDirectory -PathType Container) -and (-not (Test-Path -LiteralPath $configPath -PathType Leaf) -or -not (Test-Path -LiteralPath $manifestPath -PathType Leaf) -or -not (Test-Path -LiteralPath $binaryPath -PathType Leaf))) { throw 'HOST_INSTALLATION_UNVERIFIED' }
if (Test-Path -LiteralPath $configPath) {
    $oldConfig = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
    $configFields = @($oldConfig.PSObject.Properties.Name | Sort-Object)
    if (($configFields -join ',') -cne 'extensionId,nodePath,nodeSha256,ownerSid,port,repoRoot,sourceFiles,sourceHash,v' -or ($oldConfig.v -isnot [int] -and $oldConfig.v -isnot [long]) -or $oldConfig.v -ne 1 -or $oldConfig.ownerSid -cne $currentSid -or $oldConfig.repoRoot -isnot [string] -or -not $oldConfig.repoRoot.Equals($sourceRoot, [StringComparison]::OrdinalIgnoreCase) -or $oldConfig.extensionId -cne $ExtensionId) { throw 'HOST_INSTALLATION_CONFLICT' }
}
if (Test-Path -LiteralPath $maintenancePath) { throw 'MAINTENANCE_HOLD' }
if (-not $Apply) { Write-Output 'HOST_SETUP_READY_NO_CHANGES'; return }
$mutexBytes = [Text.Encoding]::UTF8.GetBytes($currentSid + "`n" + $sourceRoot.ToUpperInvariant() + "`n8765")
$mutexHasher = [Security.Cryptography.SHA256]::Create()
try { $mutexSuffix = [BitConverter]::ToString($mutexHasher.ComputeHash($mutexBytes)).Replace('-', '').ToLowerInvariant().Substring(0, 32) }
finally { $mutexHasher.Dispose() }
$mutexSecurity = [Security.AccessControl.MutexSecurity]::new()
$mutexSecurity.AddAccessRule([Security.AccessControl.MutexAccessRule]::new([Security.Principal.SecurityIdentifier]::new($currentSid), [Security.AccessControl.MutexRights]::FullControl, [Security.AccessControl.AccessControlType]::Allow))
$createdMutex = $false
Add-Type -AssemblyName System.Threading.AccessControl
$installMutex = [Threading.MutexAcl]::Create($false, ('Local\PMAI.Companion.' + $mutexSuffix), [ref]$createdMutex, $mutexSecurity)
$mutexHeld = $false
try {
try { $mutexHeld = $installMutex.WaitOne(20000) } catch [Threading.AbandonedMutexException] { $mutexHeld = $true }
if (-not $mutexHeld) { throw 'HOST_SETUP_BUSY' }
if ((Test-Path -LiteralPath $maintenancePath)) { throw 'MAINTENANCE_HOLD' }
Confirm-HostRegistration
[IO.Directory]::CreateDirectory($installationDirectory) | Out-Null
function Protect-HostItem([string]$Target, [bool]$Directory) {
    if ($Directory) { $acl = [Security.AccessControl.DirectorySecurity]::new() }
    else { $acl = [Security.AccessControl.FileSecurity]::new() }
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetOwner([Security.Principal.SecurityIdentifier]::new($currentSid))
    foreach ($sid in @($currentSid, 'S-1-5-18', 'S-1-5-32-544')) {
        if ($Directory) { $rule = [Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid), [Security.AccessControl.FileSystemRights]::FullControl, [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit', [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow) }
        else { $rule = [Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid), [Security.AccessControl.FileSystemRights]::FullControl, [Security.AccessControl.AccessControlType]::Allow) }
        $acl.AddAccessRule($rule)
    }
    # This fresh descriptor modifies only Owner and Access. Do not copy All sections
    # through the PowerShell provider, which can unnecessarily request SACL access.
    $sections = [Security.AccessControl.AccessControlSections]::Owner -bor [Security.AccessControl.AccessControlSections]::Access
    if ($Directory) {
        $item = [IO.DirectoryInfo]::new($Target)
        [IO.FileSystemAclExtensions]::SetAccessControl($item, [Security.AccessControl.DirectorySecurity]$acl)
        $actual = [IO.FileSystemAclExtensions]::GetAccessControl($item, $sections)
        $inheritance = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    } else {
        $item = [IO.FileInfo]::new($Target)
        [IO.FileSystemAclExtensions]::SetAccessControl($item, [Security.AccessControl.FileSecurity]$acl)
        $actual = [IO.FileSystemAclExtensions]::GetAccessControl($item, $sections)
        $inheritance = [Security.AccessControl.InheritanceFlags]::None
    }
    $rules = @($actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    $expectedWriters = @($currentSid, 'S-1-5-18', 'S-1-5-32-544')
    if ($actual.GetOwner([Security.Principal.SecurityIdentifier]).Value -cne $currentSid -or -not $actual.AreAccessRulesProtected -or $rules.Count -ne $expectedWriters.Count) { throw 'HOST_ACL_UNCONFIRMED' }
    foreach ($writer in $expectedWriters) {
        $writerRules = @($rules | Where-Object { $_.IdentityReference.Value -ceq $writer })
        if ($writerRules.Count -ne 1) { throw 'HOST_ACL_UNCONFIRMED' }
        $rule = $writerRules[0]
        if ($rule.IsInherited -or $rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or $rule.FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or $rule.InheritanceFlags -ne $inheritance -or $rule.PropagationFlags -ne [Security.AccessControl.PropagationFlags]::None) { throw 'HOST_ACL_UNCONFIRMED' }
    }
}
Protect-HostItem $installationDirectory $true
[IO.File]::WriteAllText($maintenancePath, '{"version":1,"state":"installing"}', [Text.UTF8Encoding]::new($false))
Protect-HostItem $maintenancePath $false
try {
    Copy-Item -LiteralPath $buildBinary -Destination $binaryPath -ErrorAction Stop
    [IO.File]::WriteAllText($configPath, ($config | ConvertTo-Json -Depth 6 -Compress), [Text.UTF8Encoding]::new($false))
    [IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json -Depth 3 -Compress), [Text.UTF8Encoding]::new($false))
    foreach ($item in @($binaryPath, $configPath, $manifestPath)) { Protect-HostItem $item $false }
    $registryBase = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64)
    try {
        $registration = $registryBase.CreateSubKey($registryPath)
        try { $registration.SetValue('', $manifestPath, [Microsoft.Win32.RegistryValueKind]::String) }
        finally { $registration.Dispose() }
    } finally { $registryBase.Dispose() }
    Confirm-HostRegistration
    if ((Get-FileHash -LiteralPath $binaryPath -Algorithm SHA256).Hash.ToLowerInvariant() -cne $build.binarySha256) { throw 'HOST_INSTALLATION_UNCONFIRMED' }
    Remove-Item -LiteralPath $maintenancePath -ErrorAction Stop
    Write-Output 'HOST_SETUP_INSTALLED'
} catch { throw 'HOST_SETUP_UNCONFIRMED_MAINTENANCE_HOLD' }
} finally { if ($mutexHeld) { $installMutex.ReleaseMutex() }; $installMutex.Dispose() }
