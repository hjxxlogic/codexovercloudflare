#!/usr/bin/env python3
"""Open the web workbench from the current user's Remote-SSH installation."""
import os
import re
from pathlib import Path


def command(root, socket, pin=None):
    instance = re.fullmatch(r"coc-vscode-([a-zA-Z0-9_-]{1,100})", socket.parent.name)
    if not instance:
        raise SystemExit("Expected an Agent-specific VS Code runtime directory")
    candidates = []
    for directory, prefix in ((root / "cli/servers", "Stable-"), (root / "bin", "")):
        for install in directory.glob(prefix + "*"):
            commit = install.name[len(prefix):]
            if not re.fullmatch("[a-f0-9]{40}", commit) or (pin and pin != commit):
                continue
            server = install / "server" if prefix else install
            binary = server / "bin/code-server"
            if not os.access(binary, os.X_OK):
                continue
            # Remote-SSH normally ships the headless server. A web-capable
            # installation can serve the workbench directly from the same binary.
            if (server / "out/vs/code/browser/workbench/workbench.html").is_file():
                args = [str(binary), "--extensions-dir", str(root / "extensions")]
            else:
                cli = root / ("code-" + commit)
                if not os.access(cli, os.X_OK):
                    continue
                args = [str(cli), "--cli-data-dir", str(root / "cli"), "serve-web",
                        "--commit-id", commit]
            if os.environ.get("COC_VSCODE_ACCEPT_LICENSE") == "1":
                args.append("--accept-server-license-terms")
            candidates.append((install.stat().st_mtime_ns, commit, args))
    if not candidates:
        raise SystemExit("No web-capable Remote-SSH installation or matching CLI under " + str(root))
    _, _, args = max(candidates)
    return args + ["--server-data-dir", str(root), "--socket-path", str(socket),
                   "--server-base-path", "/ide/" + instance[1], "--without-connection-token"]


def main():
    root = Path(os.environ.get("VSCODE_AGENT_FOLDER", Path.home() / ".vscode-server"))
    runtime = Path(os.environ["RUNTIME_DIRECTORY"])
    mode = runtime.stat()
    if mode.st_uid != os.getuid() or mode.st_mode & 0o077:
        raise SystemExit("VS Code Web requires a private user runtime directory")
    build = os.environ.get("COC_VSCODE_WEB_BUILD")
    if build:
        if not re.fullmatch("[a-f0-9]{40}", build) or not re.fullmatch(r"coc-vscode-[a-zA-Z0-9_-]{1,100}", runtime.name):
            raise SystemExit("Invalid managed VS Code installation")
        binary = Path.home() / ".local/share/coc/vscode-web" / build / "bin/code-server"
        args = [str(binary), "--server-data-dir", str(root), "--extensions-dir", str(root / "extensions"),
                "--socket-path", str(runtime / "editor.sock"), "--without-connection-token",
                "--server-base-path", "/ide/" + runtime.name[len("coc-vscode-"):]]
        if os.environ.get("COC_VSCODE_ACCEPT_LICENSE") == "1":
            args.append("--accept-server-license-terms")
    else:
        args = command(root, runtime / "editor.sock", os.environ.get("COC_VSCODE_COMMIT"))
    os.execv(args[0], args)


if __name__ == "__main__":
    main()
