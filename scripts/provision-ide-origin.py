"""Prepare an Access-protected Cloudflare Tunnel origin for one CoC Agent."""
import argparse
import json
import os
from pathlib import Path
import re
import tempfile
import urllib.error
import urllib.request


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    for name in ['account', 'zone', 'origin', 'dns-token-file', 'state']:
        ap.add_argument('--' + name, required=True)
    ap.add_argument('--access-token-file', type=Path)
    args = ap.parse_args()
    state = Path(args.state)
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    if state.stat().st_mode & 0o077:
        raise SystemExit('Provisioning state directory must be private')
    dns = Path(args.dns_token_file)
    if dns.stat().st_mode & 0o077 or dns.stat().st_uid != os.getuid():
        raise SystemExit('Use a private zone token file owned by the current user')
    zone_token = dns.read_text().strip()
    oauth = os.environ.get('CLOUDFLARE_API_TOKEN')
    if not oauth:
        config = Path.home() / '.config/.wrangler/config/default.toml'
        oauth = re.search(r'^oauth_token\s*=\s*"([^"]+)"', config.read_text(), re.M)[1]
    if not re.fullmatch(r'[a-z0-9.-]+', args.origin) or not args.origin.endswith('.' + args.zone):
        raise SystemExit('Expected an origin hostname under the selected zone')
    account = '/accounts/' + args.account
    api = 'https://api.cloudflare.com/client/v4'

    def call(method, path, payload=None, token=oauth, missing=False):
        body = None if payload is None else json.dumps(payload).encode()
        req = urllib.request.Request(api + path, data=body, method=method, headers={
            'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
        try:
            with urllib.request.urlopen(req, timeout=35) as response:
                return json.load(response)['result']
        except urllib.error.HTTPError as exc:
            errors = json.load(exc).get('errors', [])
            if missing and exc.code == 404:
                return None
            raise SystemExit(f'{method} {path}: {exc.code} ' + str([
                (e.get('code'), str(e.get('message', ''))[:250]) for e in errors])) from None

    def save(name, value):
        with tempfile.NamedTemporaryFile(dir=state, mode='w', delete=False) as f:
            json.dump(value, f)
        os.replace(f.name, state / name)

    z = call('GET', '/zones?name=' + args.zone)[0]['id']
    rules = f'/zones/{z}/rulesets'
    entry = rules + '/phases/http_request_firewall_custom/entrypoint'
    ref = 'coc_' + args.origin.replace('.', '_').replace('-', '_')
    rule = dict(ref=ref, description='CoC IDE private origin ' + args.origin,
                action='block', enabled=True,
                expression=f'(http.host eq "{args.origin}" and cf.worker.upstream_zone ne "{args.zone}")')
    current = call('GET', entry, token=zone_token, missing=True)
    if not current:
        call('POST', rules, dict(name='Zone custom rules', kind='zone',
             phase='http_request_firewall_custom', rules=[rule]), zone_token)
    elif not any(r.get('ref') == ref for r in current['rules']):
        call('POST', rules + '/' + current['id'] + '/rules', rule, zone_token)
    current = call('GET', entry, token=zone_token)
    if not any(all(r.get(k) == rule[k] for k in ['ref', 'expression', 'action', 'enabled'])
               for r in current['rules']):
        raise SystemExit('Could not confirm the origin protection rule')
    print('Confirmed origin WAF rule', flush=True)

    name = 'coc-' + args.origin
    tunnels = account + '/cfd_tunnel'
    candidates = call('GET', tunnels + '?is_deleted=false&name=' + name)
    if candidates and not (state / 'tunnel.json').exists():
        raise SystemExit('Existing tunnel requires its original provisioning state')
    tunnel = candidates[0] if candidates else call('POST', tunnels, dict(name=name, config_src='cloudflare'))
    save('tunnel.json', {'id':tunnel['id'], 'name':name})
    save('connector.json', call('GET', tunnels + '/' + tunnel['id'] + '/token'))
    print('Named tunnel prepared', flush=True)

    access_token = oauth
    if args.access_token_file:
        if args.access_token_file.stat().st_mode & 0o077 or args.access_token_file.stat().st_uid != os.getuid():
            raise SystemExit('Use a private Access API token file owned by the current user')
        access_token = args.access_token_file.read_text().strip()
    if not (state / 'service.json').exists():
        result = call('POST', account + '/access/service_tokens', {'name': name}, access_token)
        save('service.json', result)
    service = json.loads((state / 'service.json').read_text())
    apps = account + '/access/apps'
    existing = [a for a in call('GET', apps + '?per_page=100', token=access_token) if a.get('domain') == args.origin]
    if existing and existing[0].get('name') != name:
        raise SystemExit('Origin already belongs to a different Access app')
    app = existing[0] if existing else call('POST', apps, dict(type='self_hosted', name=name,
                                                               domain=args.origin), access_token)
    policies = apps + '/' + app['id'] + '/policies'
    policy = dict(name=name, decision='non_identity', include=[{'service_token':{'token_id':service['id']}}])
    if not call('GET', policies, token=access_token):
        call('POST', policies, policy, access_token)
    configured = call('GET', policies, token=access_token)
    if len(configured) != 1 or any(configured[0].get(k) != policy[k] for k in ['decision','include']):
        raise SystemExit('Unexpected origin Access policy')
    save('origin-app.json', {'id':app['id'], 'aud':app['aud'], 'domain':args.origin})
    print('Confirmed dedicated Access service policy', flush=True)



if __name__ == '__main__':
    main()
