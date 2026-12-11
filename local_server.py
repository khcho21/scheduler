#!/usr/bin/python3
"""Scheduler 맥 앱용 작은 웹서버 (2026-12-11).
예전에는 `python3 -m http.server`를 썼는데 종료 기능이 없어서, 같은 방식(이 폴더의 파일을 보여 줌)에
화면의 [프로그램 종료] 단추가 부르는 POST /api/shutdown만 더했다. 이 맥 안(127.0.0.1)에서만 열린다.
Dock의 Scheduler.app(Contents/MacOS/Scheduler)이 켠다. 폴더는 이 파일이 있는 곳."""
import os
import sys
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get('SCHEDULER_PORT', '9999'))
ROOT = os.path.dirname(os.path.abspath(__file__))
ALLOWED_HOSTS = {f'127.0.0.1:{PORT}', f'localhost:{PORT}'}


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def do_POST(self):
        if self.path.split('?')[0] != '/api/shutdown':
            self.send_error(404)
            return
        # 다른 웹사이트가 몰래 끄지 못하게: 주소(Host)와 출처(Origin)가 이 맥의 이 화면일 때만
        origin = self.headers.get('Origin')
        if self.headers.get('Host', '') not in ALLOWED_HOSTS or (origin and origin not in {f'http://{h}' for h in ALLOWED_HOSTS}):
            self.send_error(403)
            return
        body = b'{"status":"ok","message":"Scheduler server is shutting down"}'
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        threading.Thread(target=lambda: (__import__('time').sleep(0.5), os._exit(0)), daemon=True).start()

    def log_message(self, fmt, *args):   # 조용히
        pass


if __name__ == '__main__':
    ThreadingHTTPServer.allow_reuse_address = True
    with ThreadingHTTPServer(('127.0.0.1', PORT), Handler) as httpd:
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            sys.exit(0)
