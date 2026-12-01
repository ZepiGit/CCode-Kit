# CCode-Kit installer for Windows PowerShell 5.1 and PowerShell 7:
#   irm https://raw.githubusercontent.com/ZepiGit/CCode-Kit/main/install.ps1 | iex
#
# Environment:
#   CCKIT_REF=<branch, tag or commit>  Install that ref instead of "main".
#   CCKIT_NO_SETUP=1                   Install only; do not start "cckit setup".
#
# The whole script is one block, so a download that stops early does not parse
# and runs nothing. It never calls exit when piped to iex, because that would
# close your PowerShell window; it sets $LASTEXITCODE instead.
& {
  $ErrorActionPreference = 'Stop'

  function Say([string] $Message) { Write-Host ('ccode-kit: ' + $Message) }
  function Fail([string] $Message) { $host.UI.WriteErrorLine('ccode-kit: error: ' + $Message) }

  # Some hosts (the PowerShell ISE) turn text a program writes to stderr into
  # errors, which 'Stop' would escalate. Callers check $LASTEXITCODE instead.
  function Invoke-Native([scriptblock] $Command) {
    $ErrorActionPreference = 'Continue'
    & $Command
  }

  try {
    $problems = @()
    $nodeCmd = @(Get-Command node -CommandType Application -ErrorAction SilentlyContinue)[0]
    $npmCmd = @(Get-Command npm -CommandType Application -ErrorAction SilentlyContinue)[0]

    if (-not $nodeCmd) {
      $problems += '"node" was not found on your PATH.'
    } else {
      $nodePath = $nodeCmd.Source
      $nodeOut = Invoke-Native { & $nodePath --version }
      $nodeVersion = ([string] @($nodeOut)[0]).Trim()
      if ($LASTEXITCODE -eq 0 -and $nodeVersion -match '^v?(\d+)\.') {
        if ([int] $Matches[1] -lt 24) {
          $problems += ('Node.js ' + $nodeVersion + ' was found, but CCode-Kit needs Node.js 24 or newer.')
        }
      } else {
        $problems += 'Could not read the Node.js version from "node --version".'
      }
    }
    if (-not $npmCmd) { $problems += '"npm" was not found on your PATH.' }
    if ($problems.Count -gt 0) {
      throw (($problems + 'Install Node.js 24 or newer (npm comes with it) from https://nodejs.org/, open a new PowerShell window and run this command again.') -join "`n")
    }

    $ref = $env:CCKIT_REF
    if (-not $ref) { $ref = 'main' }
    if ($ref -notmatch '^[A-Za-z0-9._/-]+\z' -or $ref -match '\.\.|//|^[/.-]|/\z') {
      throw ('CCKIT_REF "' + $ref + '" is not a branch, tag or commit name. Use letters, digits, ".", "_", "/" and "-" only.')
    }
    $url = 'https://github.com/ZepiGit/CCode-Kit/archive/' + $ref + '.tar.gz'

    $npm = $npmCmd.Source
    Say ('Installing CCode-Kit (' + $ref + ') with npm...')
    Invoke-Native { & $npm install -g $url }
    if ($LASTEXITCODE -ne 0) {
      throw ('npm could not install CCode-Kit (exit code ' + $LASTEXITCODE + '). Check your network connection and, if you set CCKIT_REF, that the branch, tag or commit exists.')
    }

    $prefixOut = Invoke-Native { & $npm prefix -g }
    $prefix = ([string] @($prefixOut)[0]).Trim()
    if ($LASTEXITCODE -ne 0 -or -not $prefix) {
      throw 'npm could not report its global folder ("npm prefix -g" failed).'
    }
    $cckit = Join-Path $prefix 'cckit.cmd'
    if (-not (Test-Path -LiteralPath $cckit)) {
      throw ('npm finished, but ' + $cckit + ' does not exist. Please report this at https://github.com/ZepiGit/CCode-Kit/issues.')
    }
    Say ('Installed ' + $cckit)

    $setupCode = 0
    $interactive = [Environment]::UserInteractive -and -not [Console]::IsInputRedirected -and -not [Console]::IsOutputRedirected
    if ($env:CCKIT_NO_SETUP -eq '1') {
      Say 'Skipping setup because CCKIT_NO_SETUP=1. Run "cckit setup" when you are ready.'
    } elseif (-not $interactive) {
      Say 'Run "cckit setup" in a terminal to finish.'
    } else {
      Say 'Starting setup...'
      & $cckit setup
      $setupCode = [int] $LASTEXITCODE
    }

    $onPath = $false
    foreach ($entry in $env:PATH.Split([System.IO.Path]::PathSeparator)) {
      if ($entry.TrimEnd('\', '/') -ieq $prefix.TrimEnd('\', '/')) { $onPath = $true }
    }
    if (-not $onPath) {
      Say ('warning: ' + $prefix + ' is not on your PATH, so PowerShell cannot find "cckit" yet.')
      Say 'Add it for your user account with this line, then open a new PowerShell window:'
      Write-Host ("  [Environment]::SetEnvironmentVariable('Path', [Environment]::GetEnvironmentVariable('Path', 'User') + ';" + $prefix.Replace("'", "''") + "', 'User')")
    }

    if ($setupCode -ne 0) {
      Fail 'Setup did not finish; run "cckit setup" again.'
      $global:LASTEXITCODE = $setupCode
      if ($PSCommandPath) { exit $setupCode }
      return
    }
    $global:LASTEXITCODE = 0
  } catch {
    foreach ($line in ($_.Exception.Message -split "\r?\n")) { Fail $line }
    $global:LASTEXITCODE = 1
    if ($PSCommandPath) { exit 1 }
    return
  }
}
