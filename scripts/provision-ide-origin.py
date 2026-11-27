"""Prepare an Access-protected Cloudflare Tunnel origin for one CoC Agent."""
import argparse
import json
import fcntl
import subprocess
import os
from pathlib import Path
import re
import tempfile
import time
import urllib.error
import urllib.request
from urllib.parse import urlsplit


def wait_for_access(hostname, team, timeout=600):
    deadline = time.monotonic() + timeout
    while True:
        result = subprocess.run(['curl', '--silent', '--show-error', '--max-time', '12',
                                 '--output', os.devnull, '--write-out', '%{http_code} %{redirect_url}',
                                 'https://' + hostname + '/'], capture_output=True, text=True)
        status, _, redirect = result.stdout.partition(' ')
        location = urlsplit(redirect)
        if (result.returncode == 0 and status in ('302', '303', '307') and location.scheme == 'https'
                and location.hostname == team + '.cloudflareaccess.com'):
            print('Verified public TLS and personal Access login redirect', flush=True)
            return
        if time.monotonic() >= deadline:
            raise SystemExit(f'IDE HTTPS verification failed (curl {result.returncode}, HTTP {status})')
        time.sleep(10)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    for name in ['account', 'zone', 'origin', 'dns-token-file', 'state']:
        ap.add_argument('--' + name, required=True)
    ap.add_argument('--access-token-file', type=Path)
    ap.add_argument('--waf-origins', nargs='+', help='Use one WAF rule for this exact set of origin hostnames')
    ap.add_argument('--stage-bindings', action='store_true', help='Accumulate private bindings for one subsequent bulk publication')
    ap.add_argument('--publish', action='store_true', help='Publish the protected origin and Agent IDE')
    for name in ['cw-domain', 'ide-domain', 'label', 'agent-id', 'socket', 'team', 'worker', 'bindings-state']:
        ap.add_argument('--' + name)
    args = ap.parse_args()
    if args.publish:
        if not all([args.cw_domain, args.ide_domain, args.label, args.agent_id, args.socket,
                    args.team, args.worker, args.bindings_state]):
            ap.error('Publishing requires all routing and Worker parameters')
        if not (re.fullmatch(r'[a-z0-9-]+', args.label) and args.ide_domain.endswith('.' + args.zone)
                and args.socket.startswith('/') and args.cw_domain.endswith('.' + args.zone)):
            ap.error('Invalid IDE route, CW domain or socket')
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
    if args.waf_origins:
        hosts = sorted(set(args.waf_origins))
        if args.origin not in hosts or any(not re.fullmatch(r'[a-z0-9.-]+', h)
                                          or not h.endswith('.' + args.zone) for h in hosts):
            ap.error('WAF hostnames must include the origin and belong to the selected zone')
        ref = 'coc_group_' + hosts[0].replace('.', '_').replace('-', '_')
        names = ' '.join('"' + h + '"' for h in hosts)
        rule.update(ref=ref, description='CoC IDE private origins ' + hosts[0],
                    expression=f'(http.host in {{{names}}} and cf.worker.upstream_zone ne "{args.zone}")')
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

    if not args.publish:
        return

    ide_host = args.label + '.' + args.ide_domain
    browser_domain = '*.' + args.ide_domain
    all_apps = call('GET', apps + '?per_page=100', token=access_token)
    cw = next(a for a in all_apps if a.get('domain') == args.cw_domain)
    if cw.get('type') != 'self_hosted':
        raise SystemExit('Expected a self-hosted CW Access application')
    cw_policies = call('GET', apps + '/' + cw['id'] + '/policies', token=access_token)
    personal = [p for p in cw_policies if p['decision'] != 'non_identity']
    if not any(p['decision'] == 'allow' for p in personal) or not all(
            p.get('reusable') and p['decision'] in ['allow', 'deny'] for p in personal):
        raise SystemExit('Expected reusable personal CW policies')
    browser_name = 'CoC IDE ' + args.ide_domain
    browser = next((a for a in all_apps if a.get('domain') == browser_domain), None)
    policy_refs = [dict(id=p['id'], precedence=p['precedence']) for p in personal]
    settings = {k:cw[k] for k in ['allowed_idps', 'auto_redirect_to_identity', 'session_duration'] if k in cw}
    if not browser:
        browser = call('POST', apps, dict(name=browser_name, type='self_hosted',
                       domain=browser_domain, policies=policy_refs, **settings), access_token)
    if browser.get('name') != browser_name or any(browser.get(k) != v for k,v in settings.items()):
        raise SystemExit('Browser Access application configuration differs from CW')
    installed = call('GET', apps + '/' + browser['id'] + '/policies', token=access_token)
    if sorted((p['id'],p['decision'],p['precedence']) for p in personal) != sorted(
            (p['id'],p['decision'],p['precedence']) for p in installed):
        raise SystemExit('IDE personal policies differ from CW')
    print('Confirmed personal CW policies on IDE application', flush=True)

    config_path = tunnels + '/' + tunnel['id'] + '/configurations'
    ingress = [dict(hostname=args.origin, service='unix:' + args.socket,
                    originRequest=dict(access=dict(required=True, teamName=args.team, audTag=[app['aud']]))),
               dict(service='http_status:404')]
    previous = call('GET', config_path)
    prev_config = (previous or {}).get('config') or {}
    if prev_config.get('ingress') not in (None, [], ingress, [dict(service='http_status:404')]):
        raise SystemExit('Tunnel already has different ingress rules')
    call('PUT', config_path, dict(config={**prev_config, 'ingress': ingress}))
    configured = call('GET', config_path)['config']['ingress']
    if configured[0].get('originRequest',{}).get('access') != ingress[0]['originRequest']['access'] or any(
            a.get('service') != b['service'] for a,b in zip(configured,ingress)) or len(configured)!=2:
        raise SystemExit('Tunnel ingress verification failed')
    dns_path = f'/zones/{z}/dns_records'
    record = dict(type='CNAME', name=args.origin, content=tunnel['id']+'.cfargotunnel.com', proxied=True)
    records = call('GET', dns_path+'?name='+args.origin, token=zone_token)
    if not records:
        call('POST', dns_path, record, zone_token)
    records = call('GET', dns_path+'?name='+args.origin, token=zone_token)
    if len(records)!=1 or any(records[0].get(k)!=v for k,v in record.items()):
        raise SystemExit('Origin DNS record differs from the dedicated tunnel')
    print('Confirmed protected tunnel ingress and origin DNS', flush=True)

    # Workers do not return secret values. Keep the full mapping for subsequent Agents.
    shared = Path(args.bindings_state)
    if shared.parent.stat().st_mode & 0o077 or shared.parent.stat().st_uid != os.getuid():
        raise SystemExit('Expected a private directory for the shared Worker bindings')
    with open(shared.with_suffix('.lock'), 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if shared.exists() and (shared.stat().st_mode & 0o077 or shared.stat().st_uid != os.getuid()):
            raise SystemExit('Expected private shared Worker bindings')
        bindings = json.loads(shared.read_text()) if shared.exists() else {}
        remote = call('GET', account+'/workers/scripts/'+args.worker+'/settings')
        if not bindings and any(b['name'].startswith('IDE_') for b in remote['bindings']):
            raise SystemExit('Existing IDE bindings require their original shared state')
        if bindings and (bindings['IDE_DOMAIN'] != args.ide_domain or bindings['IDE_ACCESS_AUD'] != browser['aud']):
            raise SystemExit('Worker bindings belong to another IDE domain or Access application')
        origins = json.loads(bindings.get('IDE_ORIGINS', '{}'))
        if any(key != args.agent_id and entry.get('label',key)==args.label for key,entry in origins.items()):
            raise SystemExit('IDE label already in use')
        route = dict(label=args.label, hostname=args.origin, clientId=service['client_id'],
                     clientSecret=service['client_secret'])
        if args.agent_id in origins and origins[args.agent_id] != route:
            raise SystemExit('Agent already has a different origin')
        origins[args.agent_id] = route
        bindings = dict(IDE_DOMAIN=args.ide_domain, IDE_ACCESS_AUD=browser['aud'], IDE_ORIGINS=json.dumps(origins))
        with tempfile.NamedTemporaryFile(dir=shared.parent, mode='w', delete=False) as tmp:
            json.dump(bindings, tmp)
        os.replace(tmp.name, shared)
        if not args.stage_bindings:
            subprocess.run(['node', 'node_modules/wrangler/bin/wrangler.js', 'secret', 'bulk', str(shared),
                            '--name', args.worker], check=True)
    domains = account + '/workers/domains'
    current = call('GET', domains + '?hostname=' + ide_host)
    if not current:
        if call('GET', dns_path+'?name='+ide_host, token=zone_token):
            raise SystemExit('IDE hostname already has a DNS record')
        call('PUT', domains, dict(environment='production',hostname=ide_host,service=args.worker,zone_id=z))
    current = call('GET', domains + '?hostname=' + ide_host)
    if len(current)!=1 or current[0]['service'] != args.worker or current[0]['hostname'] != ide_host:
        raise SystemExit('IDE hostname is associated with a different Worker')
    print('Confirmed IDE Worker hostname', ide_host, flush=True)
    wait_for_access(ide_host, args.team)



if __name__ == '__main__':
    main()
