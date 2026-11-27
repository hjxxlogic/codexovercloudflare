"""Compatibility notice for the retired per-Agent Cloudflare provisioning command."""
import argparse


def main():
    parser = argparse.ArgumentParser(description=(
        'VS Code Web now uses /ide/<Agent ID>/ on the existing CW hostname. '
        'Use deploy-ide-users.py for local installations. See docs/VSCODE_WEB.md for migration.'
    ))
    parser.parse_args()
    parser.exit(1, parser.description + '\n')


if __name__ == '__main__':
    main()
