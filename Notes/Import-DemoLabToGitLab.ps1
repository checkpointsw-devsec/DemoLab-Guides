#Requires -Version 5.1
<#
.SYNOPSIS
  Import each immediate subfolder of GitHub DemoLab-Guides/Lab-Code into
  a separate GitLab repository under the root personal namespace.
.EXAMPLE
  .\Import-DemoLabToGitLab.ps1 -DeleteScope All
.EXAMPLE
  .\Import-DemoLabToGitLab.ps1 -DeleteScope All -Apply
.NOTES
  Requires Git for Windows, GITLAB_TOKEN environment variable (api scope),
  and network access to GitHub and the GitLab server.
  WARNING: -Apply -DeleteScope All permanently deletes ALL projects directly
  under the root personal namespace, including unrelated projects.
#>
[CmdletBinding()]
param(
    [ValidateSet('Matching','All')][string]$DeleteScope = 'Matching',
    [switch]$Apply,
    [string[]]$Folders,
    [string]$GitLabUrl = 'https://gitlab.cp-demo.lab',
    [string]$GitLabUser = 'root',
    [string]$Destination = 'C:\Users\student\Downloads',
    [ValidateSet('private','internal','public')][string]$Visibility = 'private',
    [switch]$SkipCertificateCheck
)

$ErrorActionPreference = 'Stop'
$GitLabUrl = $GitLabUrl.TrimEnd('/')
$Api = "$GitLabUrl/api/v4"
$SourceZip = 'https://github.com/checkpointsw-devsec/DemoLab-Guides/archive/refs/heads/main.zip'
$GitHubFolder = 'Lab-Code'
$Token = $env:GITLAB_TOKEN
if ([string]::IsNullOrWhiteSpace($Token)) { throw 'GITLAB_TOKEN is not set. Set $env:GITLAB_TOKEN first.' }
if (-not (Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue)) { throw 'Git for Windows is required and must be on PATH.' }
if ($SkipCertificateCheck -and $PSVersionTable.PSVersion.Major -lt 7) {
    throw '-SkipCertificateCheck requires PowerShell 7+. Prefer trusting your lab CA certificate.'
}
if ($PSVersionTable.PSVersion.Major -lt 6) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
}

function ApiRequest {
    param([string]$Method,[string]$Path,[object]$Body=$null)
    $opts = @{
        Uri = "$Api$Path"
        Method = $Method
        Headers = @{ 'PRIVATE-TOKEN' = $Token }
        ErrorAction = 'Stop'
    }
    if ($null -ne $Body) {
        $opts.ContentType = 'application/json'
        $opts.Body = ConvertTo-Json -InputObject $Body -Depth 10 -Compress
    }
    if ($SkipCertificateCheck) { $opts.SkipCertificateCheck = $true }
    return Invoke-RestMethod @opts
}

function Git {
    param([string]$WorkingDir,[string[]]$Arguments)
    Push-Location -LiteralPath $WorkingDir
    try {
        $output = & git.exe @Arguments 2>&1
        if ($LASTEXITCODE -ne 0) { throw "git $($Arguments[0]) failed: $($output -join ' ')" }
        return ($output -join "`n")
    }
    finally { Pop-Location }
}

function Get-RootProjects {
    $page = 1
    $result = @()
    do {
        $batch = @(ApiRequest 'GET' "/users/$script:UserId/projects?per_page=100&page=$page")
        foreach ($p in $batch) {
            if ($p.path_with_namespace -and $p.path_with_namespace.StartsWith("$GitLabUser/",[StringComparison]::OrdinalIgnoreCase) -and
                ($p.path_with_namespace.Split('/').Count -eq 2)) { $result += $p }
        }
        $page++
    } while ($batch.Count -eq 100)
    return ,$result
}

function Wait-Deleted {
    param([int]$ProjectId,[int]$Seconds=120)
    $end = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $end) {
        $stillThere = @(Get-RootProjects | Where-Object { $_.id -eq $ProjectId })
        if ($stillThere.Count -eq 0) { return }
        Start-Sleep -Seconds 3
    }
    throw "Project ID $ProjectId still exists after $Seconds seconds. Check GitLab deletion settings."
}

$work = Join-Path ([IO.Path]::GetTempPath()) ('demolab-import-' + [guid]::NewGuid().ToString('N'))
$zip = Join-Path $work 'github.zip'
$extract = Join-Path $work 'extracted'
$staging = Join-Path $work 'staging'
New-Item -ItemType Directory -Force -Path $work,$extract,$staging | Out-Null
$askPass = Join-Path $work 'git-askpass.cmd'
# Git uses this helper only when HTTPS authentication is requested.
# The token is read from the environment and is never written into the file.
@'
@echo off
setlocal
set "PROMPT=%~1"
echo %PROMPT% | findstr /i "username" >nul
if not errorlevel 1 (
  echo oauth2
) else (
  echo %GITLAB_TOKEN%
)
'@ | Set-Content -LiteralPath $askPass -Encoding Ascii

$previousAskPass = $env:GIT_ASKPASS
$previousTerminalPrompt = $env:GIT_TERMINAL_PROMPT
$previousCredentialHelper = $env:GIT_CONFIG_NOSYSTEM
try {
    Write-Host 'Downloading GitHub repository snapshot...'
    $download = @{ Uri = $SourceZip; OutFile = $zip; UseBasicParsing = $true }
    Invoke-WebRequest @download
    Expand-Archive -LiteralPath $zip -DestinationPath $extract -Force
    $root = @(Get-ChildItem -LiteralPath $extract -Directory)[0]
    if (-not $root) { throw 'Cannot find extracted GitHub repository.' }
    $source = Join-Path $root.FullName $GitHubFolder
    if (-not (Test-Path -LiteralPath $source -PathType Container)) { throw "GitHub folder '$GitHubFolder' not found." }
    $available = @(Get-ChildItem -LiteralPath $source -Directory | Where-Object { $_.Name -ne '.git' })
    if ($Folders -and $Folders.Count -gt 0) {
        foreach ($folder in $Folders) {
            if ($folder -notin $available.Name) { throw "Folder '$folder' not found under Lab-Code." }
        }
        $available = @($available | Where-Object { $_.Name -in $Folders })
    }
    if ($available.Count -eq 0) { throw 'No source folders found. Nothing will be deleted.' }
    foreach ($folder in $available) {
        if ($folder.Name -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') {
            throw "Unsupported GitLab repository path: $($folder.Name)"
        }
        $dest = Join-Path $staging $folder.Name
        Copy-Item -LiteralPath $folder.FullName -Destination $dest -Recurse
        if (Test-Path -LiteralPath (Join-Path $dest '.git')) { throw "Nested .git directory detected in $($folder.Name)." }
        $submodule = @(Get-ChildItem -LiteralPath $dest -Filter '.gitmodules' -Recurse -Force -File -ErrorAction SilentlyContinue)
        if ($submodule.Count -gt 0) { throw "Git submodule configuration found in $($folder.Name); import stopped for safety." }
        $lfs = @(Get-ChildItem -LiteralPath $dest -Recurse -Force -File -ErrorAction SilentlyContinue | Where-Object { $_.Length -lt 300 -and $_.Name -ne '.gitattributes' } | Select-String -Pattern '^version https://git-lfs.github.com/spec/v1$' -List -ErrorAction SilentlyContinue)
        if ($lfs.Count -gt 0) { throw "Git LFS pointer found in $($folder.Name); import stopped for safety." }
    }

    # Confirm token identity before planning deletions.
    $me = ApiRequest 'GET' '/user'
    if ($me.username -ne $GitLabUser) {
        throw "Token belongs to '$($me.username)', not '$GitLabUser'. Use a token from the intended GitLab account."
    }
    $script:UserId = [int]$me.id
    $projects = @(Get-RootProjects)
    if ($DeleteScope -eq 'All') { $toDelete = @($projects) }
    else { $toDelete = @($projects | Where-Object { $_.path -in $available.Name }) }

    Write-Host "`nSource folders: $($available.Name -join ', ')"
    Write-Host "GitLab: $GitLabUrl/$GitLabUser"
    Write-Host "DeleteScope: $DeleteScope"
    Write-Host "Existing projects selected for DELETION ($($toDelete.Count)):"
    foreach ($p in $toDelete) { Write-Host "  DELETE $($p.path_with_namespace) [ID $($p.id)]" -ForegroundColor Yellow }
    Write-Host 'New repositories:'
    foreach ($f in $available) { Write-Host "  CREATE $GitLabUrl/$GitLabUser/$($f.Name)" -ForegroundColor Cyan }
    if (-not $Apply) {
        Write-Host "`nPREVIEW ONLY. Nothing on GitLab or in $Destination was changed."
        Write-Host 'Run again with -Apply to execute.'
        return
    }

    # Initialize and commit all repositories BEFORE any remote deletions.
    foreach ($f in $available) {
        $dir = Join-Path $staging $f.Name
        Git $dir @('init','-b','main') | Out-Null
        Git $dir @('config','user.name','DemoLab Import') | Out-Null
        Git $dir @('config','user.email','demolab-import@localhost') | Out-Null
        Git $dir @('add','--all') | Out-Null
        $status = Git $dir @('status','--porcelain')
        if (-not $status) { throw "Folder $($f.Name) is empty; refusing to delete existing GitLab project." }
        Git $dir @('commit','-m',"Import DemoLab-Guides/Lab-Code/$($f.Name)") | Out-Null
    }

    # Move existing local folders aside rather than deleting them.
    New-Item -ItemType Directory -Path $Destination -Force | Out-Null
    $backup = Join-Path $Destination ('DemoLab-backup-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
    foreach ($f in $available) {
        $local = Join-Path $Destination $f.Name
        if (Test-Path -LiteralPath $local) {
            New-Item -ItemType Directory -Path $backup -Force | Out-Null
            Move-Item -LiteralPath $local -Destination (Join-Path $backup $f.Name)
        }
        Move-Item -LiteralPath (Join-Path $staging $f.Name) -Destination $local
    }
    if (Test-Path -LiteralPath $backup) { Write-Host "Local backup: $backup" }

    # Delete only projects directly under the root personal namespace.
    foreach ($p in $toDelete) {
        Write-Host "Deleting $($p.path_with_namespace)..." -ForegroundColor Yellow
        $projectId = [int]$p.id
        $path = [string]$p.path_with_namespace
        if (-not $p.marked_for_deletion_on -and -not $p.marked_for_deletion_at) {
            ApiRequest 'DELETE' "/projects/$projectId" | Out-Null
        }
        Start-Sleep -Seconds 2
        $remaining = @(Get-RootProjects | Where-Object { $_.id -eq $projectId })
        if ($remaining.Count -gt 0) {
            $current = $remaining[0]
            # GitLab may rename the path to *-deletion_pending during scheduling.
            if ($current.path_with_namespace) { $path = [string]$current.path_with_namespace }
            $encodedPath = [uri]::EscapeDataString($path)
            ApiRequest 'DELETE' "/projects/$projectId`?permanently_remove=true&full_path=$encodedPath" | Out-Null
        }
        Wait-Deleted -ProjectId $projectId
    }

    $env:GIT_ASKPASS = $askPass
    $env:GIT_TERMINAL_PROMPT = '0'
    foreach ($f in $available) {
        $name = $f.Name
        $dir = Join-Path $Destination $name
        Write-Host "Creating and pushing $GitLabUser/$name..." -ForegroundColor Cyan
        $created = ApiRequest 'POST' '/projects' @{
            name = $name
            path = $name
            visibility = $Visibility
            initialize_with_readme = $false
        }
        if ($created.path_with_namespace -ne "$GitLabUser/$name") {
            throw "GitLab created '$($created.path_with_namespace)' instead of '$GitLabUser/$name'. Stopping."
        }
        $remote = "$GitLabUrl/$GitLabUser/$name.git"
        Git $dir @('remote','add','origin',$remote) | Out-Null
        # Prevent credential helper from storing the token. Askpass uses env var.
        Git $dir @('-c','credential.helper=','push','-u','origin','main') | Out-Null
        $localCommit = (Git $dir @('rev-parse','HEAD')).Trim()
        $remoteCommit = ((Git $dir @('-c','credential.helper=','ls-remote','origin','refs/heads/main')) -split '\s+')[0]
        if ($localCommit -ne $remoteCommit) { throw "Remote commit verification failed for $name." }
        Write-Host "SUCCESS: $GitLabUrl/$GitLabUser/$name" -ForegroundColor Green
    }
    Write-Host "`nAll $($available.Count) repositories imported successfully." -ForegroundColor Green
}
finally {
    $env:GIT_ASKPASS = $previousAskPass
    $env:GIT_TERMINAL_PROMPT = $previousTerminalPrompt
    $env:GIT_CONFIG_NOSYSTEM = $previousCredentialHelper
    if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
	
	$awxUrl = "https://192.168.30.40:8443"
    $token = "OBOlXVCqxAhvmVJ9a897gSzg8az7Nt"
    $projectId = 8
    
    $headers = @{
        Authorization = "Bearer $token"
    	"Content-Type" = "application/json"
    }
    		
    # Trigger project update
    $response = Invoke-RestMethod -Uri "$awxUrl/api/v2/projects/$projectId/update/" -Method Post -Headers $headers -Body "{}"
    						
    Write-Host "Project update triggered!"
    Write-Host "Update Job ID: $($response.id)"
    
}


