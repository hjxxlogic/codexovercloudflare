#!/usr/bin/env python3
"""Resume one MCP binary transfer without putting a capability URL in argv."""
import argparse
import getpass
import hashlib
import http.client
import json
import os
from pathlib import Path
import sys
from urllib.parse import urlsplit

PART = 4 * 1024**2


class TransferError(Exception):
    """A local diagnostic that contains no link or response data."""


def upload(request, path):
    with path.open('rb') as source:
        size = os.fstat(source.fileno()).st_size
        if size > 1024**3:
            raise TransferError('file exceeds 1 GiB')
        checksum = hashlib.sha256()
        for block in iter(lambda: source.read(PART), b''):
            checksum.update(block)
        sha = checksum.hexdigest()
        state, _ = request('HEAD')
        offset = int(state['Upload-Offset'])
        if state['Upload-State'] == 'completed':
            if state['X-Content-SHA256'] != sha or offset != size:
                raise TransferError('completed upload differs from this file')
            return
        if not 0 <= offset <= size:
            raise TransferError('invalid upload offset')
        source.seek(offset)
        while True:
            data = source.read(min(PART, size - offset))
            if not data and offset < size:
                raise TransferError('source changed')
            end = offset + len(data)
            headers = {'X-Content-SHA256': sha}
            if data:
                headers['Content-Range'] = f'bytes {offset}-{end - 1}/{size}'
            elif size:
                headers['Content-Range'] = f'bytes */{size}'
            response, body = request('PUT', headers, data)
            if int(response['Upload-Offset']) != end:
                raise TransferError('unexpected upload offset')
            print(f'{end}/{size}', flush=True)
            if end == size:
                result = json.loads(body)
                if result.get('state') != 'completed' or result.get('sha256') != sha:
                    raise TransferError('unconfirmed upload')
                return
            offset = end


def download(request, path):
    if path.exists():
        raise TransferError('destination exists')
    part = Path(str(path) + '.part')
    stamp = Path(str(part) + '.etag')
    info, _ = request('HEAD')
    size, etag = int(info['X-File-Size']), info['ETag']
    if part.exists():
        if stamp.read_text() != etag or part.is_symlink():
            raise TransferError('partial file belongs to another version')
    else:
        with stamp.open('x') as marker:
            marker.write(etag)
        part.touch(exist_ok=False)
    with part.open('ab') as output:
        offset = output.tell()
        if offset > size:
            raise TransferError('partial file is too long')
        if not size:
            request('GET')
        while offset < size:
            end = min(size, offset + PART)
            response, data = request('GET', {
                'Range': f'bytes={offset}-{end - 1}', 'If-Range': etag,
            })
            if (response.get('Content-Range') != f'bytes {offset}-{end - 1}/{size}'
                    or response['ETag'] != etag or len(data) != end - offset):
                raise TransferError('unexpected download range')
            output.write(data)
            output.flush()
            offset = end
            print(f'{offset}/{size}', flush=True)
    os.link(part, path)
    part.unlink()
    stamp.unlink()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('direction', choices=['upload', 'download'])
    parser.add_argument('path', type=Path)
    args = parser.parse_args()
    url = urlsplit((getpass.getpass('MCP URL: ') if sys.stdin.isatty()
                    else sys.stdin.readline()).strip())
    if not url.hostname or url.username or url.password or url.fragment:
        raise TransferError('invalid MCP URL')
    if url.scheme == 'https':
        connection = http.client.HTTPSConnection
    elif url.scheme == 'http' and url.hostname in ('127.0.0.1', 'localhost', '::1'):
        connection = http.client.HTTPConnection
    else:
        raise TransferError('expected HTTPS link')

    def request(method, headers=None, data=None):
        conn = connection(url.hostname, url.port, timeout=180)
        try:
            conn.request(method, url.path + '?' + url.query, body=data, headers=headers or {})
            response = conn.getresponse()
            if response.status not in (200, 206):
                raise TransferError(f'{method} returned HTTP {response.status}')
            return response.headers, response.read(PART + 1)
        finally:
            conn.close()

    (upload if args.direction == 'upload' else download)(request, args.path)


if __name__ == '__main__':
    try:
        main()
    except TransferError as error:
        sys.exit(f'Transfer interrupted: {error}')
    except (OSError, http.client.HTTPException, ValueError, KeyError, TypeError) as error:
        sys.exit(f'Transfer interrupted ({type(error).__name__}). Check the file and link before resuming.')
