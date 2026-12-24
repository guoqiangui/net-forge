param([int]$TimeoutMs = 12000)

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class W32Bubble {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, System.Text.StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, uint d, IntPtr e);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  public static System.Collections.Generic.List<IntPtr> FindBubbles() {
    var list = new System.Collections.Generic.List<IntPtr>();
    EnumWindows((hWnd, lParam) => {
      if (!IsWindowVisible(hWnd)) return true;
      var sb = new System.Text.StringBuilder(256);
      GetClassName(hWnd, sb, 256);
      string cls = sb.ToString();
      if (cls == "Chrome_WidgetWin_1" || cls == "Chrome_WidgetWin_2") {
        RECT r;
        if (GetWindowRect(hWnd, out r)) {
          int w = r.Right - r.Left;
          int h = r.Bottom - r.Top;
          if (w >= 360 && w <= 560 && h >= 140 && h <= 320) {
            list.Add(hWnd);
          }
        }
      }
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
"@

$deadline = (Get-Date).AddMilliseconds($TimeoutMs)
while ((Get-Date) -lt $deadline) {
  $handles = [W32Bubble]::FindBubbles()
  foreach ($h in $handles) {
    $r = New-Object W32Bubble+RECT
    [W32Bubble]::GetWindowRect($h, [ref]$r) | Out-Null
    # 点击「允许」按钮（位于气泡右下方左侧按钮）
    $x = [int]($r.Left + ($r.Right - $r.Left) - 126)
    $y = [int]($r.Bottom - 40)
    [W32Bubble]::SetCursorPos($x, $y) | Out-Null
    Start-Sleep -Milliseconds 60
    [W32Bubble]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
    Start-Sleep -Milliseconds 30
    [W32Bubble]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)
    Start-Sleep -Milliseconds 400
    $stillThere = $false
    foreach ($h2 in [W32Bubble]::FindBubbles()) { if ($h2 -eq $h) { $stillThere = $true } }
    if (-not $stillThere) {
      Write-Output "ALLOWED"
      exit 0
    }
  }
  Start-Sleep -Milliseconds 200
}
Write-Output "TIMEOUT"
exit 1
