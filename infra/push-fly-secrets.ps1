<#
.SYNOPSIS
  Gives each Fly app the settings and secrets OpenTofu renders (app-env.tf, output fly_secrets), staged for its next deploy.
  Checks only, unless -Write.

.DESCRIPTION
  The Fly twin of push-env.ps1 (push-fly-secrets.sh does the same with bash and jq). Run it from a window where
  `. .\infra\env.ps1` has been run: it reads `tofu output`, and flyctl acts with that window's FLY_API_TOKEN.

  By default it only CHECKS: for each app it lists, by name and never by value, the secrets OpenTofu would set (new, or already on
  Fly) and those only on Fly. Those are kept (a BACKUP_PING_URL set by hand, say), except that it says how to remove one that should
  go (RESTORE_PREFIX after the cutover). Fly shows only a digest of each value, so a changed value shows as "on Fly"; -Write sets it
  again either way. -Write then runs `fly secrets import --stage`: the secrets are saved, and reach the machine with the app's next
  deploy (fly-deploy.yml, or `fly deploy`); nothing running is restarted.

  The secrets go to flyctl on its standard input, never on a command line.

.PARAMETER Write
  Import the secrets. Without it, nothing on Fly changes.

.PARAMETER Only
  Just one environment: staging or production.

.PARAMETER FromJson
  Read `tofu output -json` from this file instead of running tofu (for testing).
#>
param(
    [switch]$Write,
    [ValidateSet("", "staging", "production")][string]$Only = "",
    [string]$FromJson = ""
)
$ErrorActionPreference = "Stop"

$fly = Get-Command flyctl -ErrorAction SilentlyContinue
if (-not $fly) { $fly = Get-Command fly -ErrorAction SilentlyContinue }
if (-not $fly) { throw "flyctl is not on the PATH (https://fly.io/docs/flyctl/install/)" }
if (-not $env:FLY_API_TOKEN) { throw "FLY_API_TOKEN is not set: run . .\infra\env.ps1 first, so flyctl acts on Tectonic's Fly account" }

if ($FromJson) {
    $outputs = Get-Content $FromJson -Raw | ConvertFrom-Json
} else {
    if (-not (Get-Command tofu -ErrorAction SilentlyContinue)) { throw "tofu is not on the PATH (run . .\infra\env.ps1 first)" }
    Push-Location $PSScriptRoot
    try { $outputs = (tofu output -json) -join "`n" | ConvertFrom-Json } finally { Pop-Location }
}
if (-not $outputs.fly_secrets.value.staging) { throw "tofu has no fly_secrets output: run tofu apply first" }

# Runs flyctl with its standard input given exactly: UTF-8 with no byte-order mark, LF line endings. A PowerShell pipe would add
# CRLFs, which fly secrets import could keep inside each value; and the writer .NET gives a child's standard input takes the
# console's encoding, which in a UTF-8 window puts a byte-order mark in front of the first name. So the console's encoding is
# BOM-less UTF-8 for the moment flyctl starts.
function Invoke-Fly([string]$Arguments, [string]$InputText = "") {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $fly.Source
    $psi.Arguments = $Arguments
    $psi.RedirectStandardInput = $true; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
    $psi.UseShellExecute = $false
    $utf8 = New-Object System.Text.UTF8Encoding $false
    $consoleEncoding = [Console]::InputEncoding
    [Console]::InputEncoding = $utf8
    try { $p = [System.Diagnostics.Process]::Start($psi) } finally { [Console]::InputEncoding = $consoleEncoding }
    $stderrRead = $p.StandardError.ReadToEndAsync()
    $p.StandardInput.Write(($InputText -replace "`r`n", "`n"))
    $p.StandardInput.Close()
    $stdout = $p.StandardOutput.ReadToEnd(); $stderr = $stderrRead.Result
    $p.WaitForExit()
    [pscustomobject]@{ ExitCode = $p.ExitCode; Output = $stdout.TrimEnd(); Error = $stderr.Trim() }
}

foreach ($environment in @("staging", "production")) {
    if ($Only -and $Only -ne $environment) { continue }
    $app = $outputs.fly_apps.value.$environment
    $contents = $outputs.fly_secrets.value.$environment
    if (-not $app -or -not $contents) { throw "tofu has no fly app or secrets for $environment : run tofu apply first" }
    $desired = @($contents -split "`n" | Where-Object { $_ -match "^[A-Za-z_][A-Za-z0-9_]*=" } | ForEach-Object { ($_ -split "=", 2)[0] })

    Write-Host "== $app ($environment)"
    $listed = Invoke-Fly "secrets list -a $app --json"
    if ($listed.ExitCode -ne 0) { throw "could not list $app's secrets (does the app exist, and is FLY_API_TOKEN for its organization?): $($listed.Error)" }
    # Windows PowerShell passes a parsed JSON array down the pipe as ONE object, so an empty list would become one blank name.
    $parsed = $listed.Output | ConvertFrom-Json
    $onFly = @(@($parsed) | Where-Object { $_ -and $_.name } | ForEach-Object { $_.name })

    foreach ($name in $desired) {
        if ($onFly -contains $name) { Write-Host "  on Fly   $name" } else { Write-Host "  new      $name" }
    }
    foreach ($name in $onFly) {
        if ($desired -notcontains $name) {
            $hint = if ($name -eq "RESTORE_PREFIX") { " (the cutover is over: remove it with fly secrets unset RESTORE_PREFIX -a $app)" } else { "" }
            Write-Host "  kept     $name, only on Fly$hint"
        }
    }

    if ($Write) {
        $result = Invoke-Fly "secrets import --stage -a $app" $contents
        if ($result.Output) { Write-Host $result.Output }
        if ($result.ExitCode -ne 0) { throw "fly secrets import failed for $app : $($result.Error)" }
        Write-Host "  staged: $app picks them up at its next deploy"
    }
}

Write-Host ""
if (-not $Write) { Write-Host "Nothing was changed. Run again with -Write to import them." }
