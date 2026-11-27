# Build single self-contained Linux amd64 binary (with embedded Vue frontend)
$ErrorActionPreference = "Stop"

Write-Host "1/2 Building Vue 3 frontend..."
Push-Location "$PSScriptRoot\frontend"
npm run build
Pop-Location

Write-Host "2/2 Cross-compiling Linux amd64 Go binary..."
New-Item -ItemType Directory -Force -Path "$PSScriptRoot\dist" | Out-Null
Push-Location "$PSScriptRoot\backend"
$env:CGO_ENABLED = "0"
$env:GOOS = "linux"
$env:GOARCH = "amd64"
go build -trimpath -ldflags="-s -w" -o "$PSScriptRoot\dist\openhongguo-web-linux-amd64" .
Remove-Item Env:\GOOS, Env:\GOARCH, Env:\CGO_ENABLED -ErrorAction SilentlyContinue
Pop-Location

Write-Host "Done! Output: $PSScriptRoot\dist\openhongguo-web-linux-amd64"
