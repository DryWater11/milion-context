"""Show a desktop notification (stdlib only).

Usage: python notify.py TITLE MESSAGE
Exit 0: handed to the desktop. Exit 1: could not be shown; the reason is on stderr.
"""
import os
import subprocess
import sys

# Windows PowerShell 5.1: PowerShell 7 cannot load these WinRT types. The text comes in through the environment and is
# added as text nodes, so nothing in it is run or parsed.
WINDOWS = r"""
$ErrorActionPreference = 'Stop'
[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent('ToastText02')
$text = $xml.GetElementsByTagName('text')
[void]$text.Item(0).AppendChild($xml.CreateTextNode($env:NOTIFY_TITLE))
[void]$text.Item(1).AppendChild($xml.CreateTextNode($env:NOTIFY_MESSAGE))
$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app)
if ("$($notifier.Setting)" -like 'Disabled*') { throw "Windows notifications are off: $($notifier.Setting)" }
$notifier.Show([Windows.UI.Notifications.ToastNotification]::new($xml))
"""
MACOS = ('display notification (system attribute "NOTIFY_MESSAGE") '
         'with title (system attribute "NOTIFY_TITLE")')


def command(platform: str, title: str, message: str) -> list[str]:
    if platform == "win32":
        return ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", WINDOWS]
    if platform == "darwin":
        return ["osascript", "-e", MACOS]
    return ["notify-send", "--", title, message]


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print(__doc__, file=sys.stderr)
        return 1
    title, message = argv
    env = {**os.environ, "NOTIFY_TITLE": title, "NOTIFY_MESSAGE": message}
    try:
        done = subprocess.run(command(sys.platform, title, message), env=env, capture_output=True, text=True,
                              errors="replace", timeout=30)
    except (OSError, subprocess.TimeoutExpired) as e:
        print(f"notify: {e}", file=sys.stderr)
        return 1
    if done.returncode:
        print(f"notify: {done.stderr.strip() or f'exit {done.returncode}'}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
