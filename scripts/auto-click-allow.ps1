param(
  [int]$TimeoutMs = 12000,
  [string]$ProfileDir = ''
)

# Click the "Allow" button on Chrome's native permission bubble via UI Automation InvokePattern.
# Pure ASCII file on purpose: Windows PowerShell 5.1 decodes BOM-less UTF-8 as GBK, which breaks non-ASCII literals.
# Safety guards:
#  1. Only inspects top-level Chrome_WidgetWin_1 windows owned by chrome.exe processes whose CommandLine contains $ProfileDir.
#  2. Requires BOTH Allow and Deny buttons to exist, so normal page buttons named "Allow" are never clicked.
#  3. Uses UIA InvokePattern.Invoke(): does not move the global mouse cursor and does not require foreground focus.

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class W32UiaPid {
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
}
"@

if (-not $ProfileDir) {
  Write-Output "NO_PROFILE_DIR"
  exit 2
}

function Get-TestChromePids([string]$dir) {
  $list = @()
  try {
    $procs = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" -ErrorAction SilentlyContinue
    foreach ($p in $procs) {
      if ($p.CommandLine -and $p.CommandLine.Contains($dir)) {
        $list += [int]$p.ProcessId
      }
    }
  } catch {}
  return $list
}

$deadline = (Get-Date).AddMilliseconds($TimeoutMs)
$auto = [System.Windows.Automation.AutomationElement]
$prop = [System.Windows.Automation.PropertyCondition]
$treeDesc = [System.Windows.Automation.TreeScope]::Descendants

while ((Get-Date) -lt $deadline) {
  $pids = Get-TestChromePids $ProfileDir
  if ($pids.Count -gt 0) {
    try {
      $root = $auto::RootElement
      $clsCond = New-Object $prop($auto::ClassNameProperty, 'Chrome_WidgetWin_1')
      $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $clsCond)
      foreach ($w in $wins) {
        try {
          $h = [IntPtr]$w.Current.NativeWindowHandle
          $procId = 0
          [void][W32UiaPid]::GetWindowThreadProcessId($h, [ref]$procId)
          if ($pids -notcontains [int]$procId) { continue }

          $btnCond = New-Object $prop($auto::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
          $btns = $w.FindAll($treeDesc, $btnCond)

          $allowBtn = $null
          $hasDeny = $false
          foreach ($b in $btns) {
            $name = $b.Current.Name
            # Chinese labels via \uXXXX regex escapes (independent of file encoding):
            # \u5141\u8bb8 = Allow, \u62d2\u7edd = Deny, \u963b\u6b62 = Block
            if ($name -match '^(\u5141\u8bb8|Allow)$') { $allowBtn = $b }
            if ($name -match '^(\u62d2\u7edd|Block|Don''t allow|\u963b\u6b62)$') { $hasDeny = $true }
          }

          if ($null -ne $allowBtn -and $hasDeny) {
            $ip = $allowBtn.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
            if ($null -ne $ip) {
              $ip.Invoke()
              Write-Output "ALLOWED"
              exit 0
            }
          }
        } catch {}
      }
    } catch {}
  }
  Start-Sleep -Milliseconds 150
}

Write-Output "TIMEOUT"
exit 1
