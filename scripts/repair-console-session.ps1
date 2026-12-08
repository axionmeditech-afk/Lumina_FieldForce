# Run in the affected interactive PowerShell window:
# . .\scripts\repair-console-session.ps1
# Session-only fallback for PSReadLine cursor-rendering crashes.
# Does not change your profile, saved history, installed modules or application.
Remove-Module PSReadLine -ErrorAction SilentlyContinue
Write-Host 'PSReadLine disabled in this window. Restart the terminal to restore it.'
