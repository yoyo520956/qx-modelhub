#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
ModelHub LAN 桥 —— 让「手机 IP + 端口」形式的客户端直接连上 ModelHub 网关。

背景：Quantumult X 的 [http_backend] 只能监听 127.0.0.1:9999，且端口不可改。
      本脚本在 0.0.0.0:1234 起一个极简 HTTP 服务，把请求原样透传给 QX 的
      127.0.0.1:9999/mh/...，于是同一 WiFi 下的任何设备（或本机其他 App）
      都可以用 http://<手机IP>:1234/v1 + API Key 访问 ModelHub。

  · 只需 Python3 标准库，无第三方依赖
  · 保留 Authorization / x-api-key 头（客户端填的网关 Key 原样透传）
  · /v1/* → QX /mh/v1/*   ，其余原样转发
  · 流式(SSE)逐块透传，不吞字

用法：
  python3 modelhub-lan.py              # 默认 0.0.0.0:1234
  python3 modelhub-lan.py --port 1234 --qx http://127.0.0.1:9999
  nohup python3 modelhub-lan.py > /tmp/mh-lan.log 2>&1 &

qx 侧对应配置（QX-modelhub.conf）：
  [http_backend]
  https://raw.githubusercontent.com/yoyo520956/qx-modelhub/main/modelhub-gw.js, tag=ModelHub网关, path=^/mh/, enabled=true
"""
import argparse
import http.client
import http.server
import sys
import threading

P = argparse.ArgumentParser(description='ModelHub LAN bridge: 0.0.0.0:1234 → QX http_backend')
P.add_argument('--host', default='0.0.0.0', help='监听地址（默认 0.0.0.0，局域网可连）')
P.add_argument('--port', type=int, default=1234, help='监听端口（默认 1234）')
P.add_argument('--qx', default='http://127.0.0.1:9999', help='QX http_backend 地址')
P.add_argument('--prefix', default='/mh', help='QX 侧路径前缀')
A = P.parse_args()

DROP_REQ = {'host', 'connection', 'content-length', 'transfer-encoding', 'accept-encoding'}


def qx_conn():
    u = A.qx.split('://', 1)
    return http.client.HTTPConnection(u[1].split(':')[0], int(u[1].split(':')[1]) if ':' in u[1] else 80, timeout=600)


class H(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def _upstream_path(self):
        p = self.path.split('?', 1)
        path, query = p[0], (p[1] if len(p) > 1 else '')
        # 客户端用 /v1/... ，QX 侧挂在 /mh 前缀下
        if path == '/v1' or path.startswith('/v1/'):
            path = A.prefix + path
        elif path == '/' or path == '':
            path = A.prefix + '/'
        return path + ('?' + query if query else '')

    def _proxy(self, method):
        body = None
        n = self.headers.get('Content-Length')
        if n:
            body = self.rfile.read(int(n))
        headers = {k: v for k, v in self.headers.items() if k.lower() not in DROP_REQ}
        headers['Connection'] = 'close'
        try:
            c = qx_conn()
            c.request(method, self._upstream_path(), body=body, headers=headers)
            r = c.getresponse()
        except Exception as e:  # QX 没起 / 隧道没开
            self.send_error_body(502, 'QX http_backend 不可达：%s（确认 QX 隧道已开、配置已加载）' % e)
            return
        try:
            self.send_response(r.status)
            for k, v in r.getheaders():
                if k.lower() in ('connection', 'content-length', 'transfer-encoding'):
                    continue
                self.send_header(k, v)
            self.send_header('Transfer-Encoding', 'chunked')
            self.end_headers()
            while True:
                chunk = r.read(4096)
                if not chunk:
                    break
                self.wfile.write(('%x\r\n' % len(chunk)).encode() + chunk + b'\r\n')
                self.wfile.flush()
            self.wfile.write(b'0\r\n\r\n')
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            r.close()
            c.close()

    def send_error_body(self, code, msg):
        payload = ('{"error":{"message":"%s","type":"lan_bridge"}}' % msg.replace('"', "'")).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        self._proxy('GET')

    def do_POST(self):
        self._proxy('POST')

    def do_PUT(self):
        self._proxy('PUT')

    def do_DELETE(self):
        self._proxy('DELETE')

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Headers', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS')
        self.end_headers()

    def log_message(self, fmt, *a):
        sys.stdout.write('[lan] %s\n' % (fmt % a))
        sys.stdout.flush()


if __name__ == '__main__':
    srv = http.server.ThreadingHTTPServer((A.host, A.port), H)
    print('ModelHub LAN bridge  →  http://%s:%d/v1   (QX: %s%s)' % (A.host, A.port, A.qx, A.prefix))
    print('其他设备可填 Base URL: http://<本机局域网IP>:%d/v1' % A.port)
    srv.serve_forever()