"""Serve the compiled CodePage and the disposable pilot fixture on loopback."""
import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, urlopen

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('metadata', type=Path)
parser.add_argument('web_dist', type=Path)
parser.add_argument('--port', type=int, default=15175)
parser.add_argument('--review-index', help='Pin the reviewer shortcut to this pilot index version')
parser.add_argument('--editor', action='store_true', help='Enable guide editing against a disposable local fixture')
args = parser.parse_args()
fixture = json.loads(args.metadata.read_text())
base = fixture['panelBaseUrl']
if urlsplit(base).hostname != '127.0.0.1' or not (args.web_dist / 'index.html').is_file():
    parser.error('requires a loopback fixture and a compiled Web distribution')
asset = dict(fixture['asset'], name='Memhub', repo_name='Memhub')
user, team, agent = (fixture[key] for key in ('user', 'team', 'agent'))
routes = {
    'auth/verify': {'valid': True, 'user': user},
    'team/list': {'items': [team], 'total': 1}, 'team/get': team,
    'team-member/list': {'items': [dict(user_id=user['user_id'], team_id=team['team_id'], role='member', status='active')], 'total': 1},
    'agent/list': {'items': [agent], 'total': 1}, 'user/get': user, 'user/batch-get': {'items': [user], 'total': 1},
    'knowledge/code-graph/team-assets': {'items': [asset], 'total': 1},
    'knowledge/code-graph/my-assets': {'items': [asset], 'total': 1},
    'knowledge/agent-fixed': {'items': [dict(asset, agent_id=agent['agent_id'])], 'total': 1},
    'knowledge/code-graph/get': asset,
}
graph = 'knowledge/code-graph/'
queries = {graph + path for path in ('graph', 'graph-node', 'graph-source', 'graph-tree', 'graph-search',
                                      'guides/list', 'guides/get', 'guides/search', 'reviews/list', 'reviews/compare',
                                      'search', 'explore')}
editor_paths = {graph + 'guides/' + action for action in
                ('editor', 'history', 'generate', 'save', 'publish', 'withdraw', 'feedback')}
instances = {'instances': [{'instance_id': 'service-browser', 'name': 'Memhub 试点', 'gateway_endpoint': base}], 'capabilities': {'analyticsEnabled': False}}


class Reader(SimpleHTTPRequestHandler):
    def reply(self, code, data, mime='application/json'):
        self.send_response(code)
        self.send_header('Content-Type', mime + '; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        path = urlsplit(self.path).path
        if path in ('/start', '/review/l1'):
            session = json.dumps({'instanceId': 'service-browser', 'instanceName': 'Memhub', 'userKey': 'fixture-only', 'user': user})
            destination = '/#/code'
            if path == '/review/l1':
                query = {'code-guide-asset': asset['code_graph_id'], 'code-guide': 'memhub-l1-search',
                         'code-guide-step': '0', 'code-guide-anchor': '0', 'code-guide-commit': asset['commit_hash']}
                if args.review_index:
                    query['code-guide-index'] = args.review_index
                destination += '?' + urlencode(query)
            html = """<!doctype html><meta charset="utf-8"><script>
localStorage.setItem('tdai-panel.session', %s);
localStorage.setItem('tdai-memory.activeTeam.v1', %s);
localStorage.setItem('tdai-panel.onboarded.user-browser','1');
localStorage.setItem('tdai-memory.lang','zh-CN');
location.replace(%s);</script>""" % (json.dumps(session), json.dumps(team['team_id']), json.dumps(destination))
            return self.reply(200, html.encode(), 'text/html')
        if path == '/api/v1/meta/instances':
            return self.reply(200, json.dumps(instances).encode())
        if path.startswith('/api/'):
            return self.reply(404, b'{}')
        super().do_GET()

    def do_POST(self):
        path = urlsplit(self.path).path.removeprefix('/api/v1/')
        if path == 'meta/instances':
            return self.reply(200, json.dumps(instances).encode())
        if path.startswith('meta/'):
            path = path[5:]
        if path in queries or (args.editor and path in editor_paths):
            if path in editor_paths and (self.headers.get_content_type() != 'application/json' or
                                        self.headers.get('Origin') != f'http://127.0.0.1:{args.port}'):
                return self.reply(403, b'{}')
            length = int(self.headers.get('Content-Length', '0'))
            if not 0 < length <= 65536:
                return self.reply(400, b'{}')
            try:
                body = json.loads(self.rfile.read(length))
                if body.get('code_graph_id') != asset['code_graph_id']:
                    return self.reply(403, b'{}')
                req = Request(base + '/api/v1/' + path, headers=fixture['headers'], data=json.dumps(body).encode())
                with urlopen(req, timeout=15) as response:
                    return self.reply(response.status, response.read())
            except HTTPError as err:
                return self.reply(err.code, err.read())
            except (ValueError, AttributeError, URLError):
                return self.reply(502, b'{}')
        if path.startswith(graph) and path not in routes:
            return self.reply(403, b'{"code":403}')
        self.reply(200, json.dumps({'code': 0, 'message': 'ok', 'data': routes.get(path, {'items': [], 'total': 0})}).encode())


if __name__ == '__main__':
    server = ThreadingHTTPServer(('127.0.0.1', args.port), partial(Reader, directory=args.web_dist.resolve()))
    server.serve_forever()
