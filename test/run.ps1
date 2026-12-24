<#
  Tests who may ask the engine for anything, and the window's frame:  pwsh test/run.ps1
  Everything happens in a scratch folder and on a desktop that is never shown. -Native points at another copy of native/
  (an older one, say), -Keep leaves the scratch folder, -Serve runs the engine alone for a browser to be pointed at.
#>
param([string]$Native, [string]$Work, [switch]$Keep, [switch]$Serve)
$ErrorActionPreference = 'Stop'
$App = Split-Path -Parent $PSScriptRoot
if (-not $Native) { $Native = "$App\native" }
if (-not $Work) { $Work = Join-Path ([IO.Path]::GetTempPath()) ("shepherd-test-" + [guid]::NewGuid().ToString('N').Substring(0, 8)) }
New-Item -ItemType Directory -Force "$Work\app", "$Work\bin" | Out-Null
Copy-Item "$App\public", "$App\lib" "$Work\app" -Recurse -Force
Copy-Item "$App\*.ico", "$App\*.png", "$App\*.svg", "$App\*.webmanifest" "$Work\app"
Copy-Item "$App\Microsoft.Web.WebView2.*.dll", "$App\WebView2Loader.dll" "$Work\bin"
$csc = "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$build = @('/nologo', '/nowarn:0067', '/target:exe', '/platform:x64', '/main:OwnRequestsTest', "/out:$Work\bin\own-requests.exe",
  "/reference:$App\Microsoft.Web.WebView2.Core.dll", "/reference:$App\Microsoft.Web.WebView2.WinForms.dll",
  '/reference:System.dll', '/reference:System.Core.dll', '/reference:System.Drawing.dll', '/reference:System.Windows.Forms.dll',
  '/reference:System.IO.Compression.dll', '/reference:System.IO.Compression.FileSystem.dll', '/reference:System.Xml.dll', '/reference:System.Xml.Linq.dll',
  "$PSScriptRoot\own-requests.cs") + (Get-ChildItem "$Native\*.cs").FullName
& $csc $build
if ($LASTEXITCODE -ne 0) { throw 'The test did not compile' }
if ($Serve) { & "$Work\bin\own-requests.exe" serve $Work } else { & "$Work\bin\own-requests.exe" all $Work "$Native\Server.cs" }
$code = $LASTEXITCODE
if (-not $Keep) { Start-Sleep -Seconds 2; Remove-Item -LiteralPath $Work -Recurse -Force -ErrorAction SilentlyContinue }
exit $code
