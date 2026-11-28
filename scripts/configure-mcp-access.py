"""Configure the public OAuth protocol endpoints on the production CoC domain."""
import argparse
import json
from pathlib import Path
from urllib.request import Request, urlopen
from urllib.error import HTTPError

p = argparse.ArgumentParser(description=__doc__)
p.add_argument('--token-file', type=Path, required=True)
p.add_argument('--apply', action='store_true')
args = p.parse_args()
base = 'https://api.cloudflare.com/client/v4/accounts/6081c65734701e00a8ef4554443e2688/access'
headers = {'Authorization': 'Bearer ' + args.token_file.read_text().strip(),
           'Content-Type': 'application/json'}

def call(path, payload=None):
    req = Request(base + path, headers=headers, data=None if payload is None else json.dumps(payload).encode())
    try:
        with urlopen(req, timeout=30) as result:
            return json.load(result)['result']
    except HTTPError as error:
        raise SystemExit(f'Cloudflare Access HTTP {error.code}: {json.load(error).get("errors")}')

domain = 'r.xlogic.cc'
paths = ['/mcp', '/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server']
destinations = [{'type': 'public', 'uri': domain + path} for path in paths]
apps = call('/apps?per_page=100')
name = 'CoC MCP public protocol'
previous = next((app for app in apps if app['name'] == name), None)
source = next(app for app in apps if app.get('domain') == domain + '/downloads')
policy = next(row for row in call('/apps/' + source['id'])['policies']
              if row['decision'] == 'bypass' and row['include'] == [{'everyone': {}}] and row['reusable'])
if previous:
    config = call('/apps/' + previous['id'])
    if (config['destinations'] != destinations or
            [policy['id']] != [row['id'] for row in config['policies']]):
        raise SystemExit('Existing MCP Access application differs from expected configuration')
    print('MCP Access application verified')
elif args.apply:
    config = call('/apps', {'type': 'self_hosted', 'name': name, 'domain': domain + paths[0],
                            'destinations': destinations, 'policies': [{'id': policy['id'], 'precedence': 1}],
                            'app_launcher_visible': False})
    print('MCP Access application created', config['id'])
else:
    print('Will create MCP Access application for', ', '.join(domain + path for path in paths))
