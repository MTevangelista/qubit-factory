#!/usr/bin/env python3
"""Servidor local do painel da fábrica: serve factory/ (como o http.server) e recebe as ações da pessoa.

Uso (da raiz do projeto):
    python3 plugins/qubit/scripts/factory-serve.py [--port 8000] [--dir factory]

Abre http://localhost:8000/office.html. O painel "Esperando por você" ganha botões:
    Aprovar  -> claude -p "/qubit approve <id>"
    Ajustar  -> claude -p "/qubit rework <id> <nota>"
    Limpar   -> factory-cleanup-finish.sh <repo> <id>   (sem Claude; só depois do merge, e o script confere o merge)

O Claude roda em segundo plano, na raiz do projeto, com a saída em factory/jobs/<id>/actions/<hora>-<ação>.log.
Os hooks e as regras da fábrica valem como em qualquer sessão (o guard.sh continua bloqueando force push etc.).

Ambiente:
    FACTORY_CLAUDE_BIN         binário do Claude (padrão: "claude" no PATH)
    FACTORY_SERVE_CLAUDE_ARGS  argumentos extras (padrão: "--permission-mode auto"); ex.: "--permission-mode acceptEdits"

Segurança: escuta só em 127.0.0.1; POST só com JSON, Host local e Origin igual ao do próprio servidor
(bloqueia formulários e fetch de outros sites e DNS rebinding); job-id validado; status conferido contra o job.json;
uma ação por job de cada vez; o Claude é chamado sem shell (argumentos em lista).
"""
import argparse
import datetime as dt
import functools
import http.server
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import threading

JOB_ID = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$')
# Quais status aceitam cada ação (espelha a tabela de comandos do SKILL.md).
ALLOWED = {
    'approve': {'approving', 'needs-human'},
    'rework': {'approving', 'needs-human', 'mr-open'},
    'cleanup': {'mr-open'},
}
CLEANUP = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'factory-cleanup-finish.sh')
MAX_NOTE = 2000
MAX_BODY = 16 * 1024
DEFAULT_ARGS = '--permission-mode auto'

LOCK = threading.Lock()
RUNNING = {}   # job-id -> subprocess.Popen


def now_iso():
    return dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def pid_alive(pid):
    try:
        os.kill(int(pid), 0)
        return True
    except (OSError, ValueError, TypeError):
        return False


class Factory:
    def __init__(self, factory_dir, port):
        self.dir = os.path.realpath(factory_dir)
        self.root = os.path.dirname(self.dir)
        self.port = port
        self.claude = shutil.which(os.environ.get('FACTORY_CLAUDE_BIN', 'claude'))
        self.args = shlex.split(os.environ.get('FACTORY_SERVE_CLAUDE_ARGS', DEFAULT_ARGS))

    def job_dir(self, job_id):
        if not JOB_ID.match(job_id or ''):
            return None
        d = os.path.join(self.dir, 'jobs', job_id)
        return d if os.path.isfile(os.path.join(d, 'job.json')) else None

    def record_path(self, jd):
        return os.path.join(jd, 'actions')

    # Última ação de cada job (lida do disco, para sobreviver a um restart do servidor).
    def actions(self):
        out = {}
        jobs = os.path.join(self.dir, 'jobs')
        for job_id in sorted(os.listdir(jobs)) if os.path.isdir(jobs) else []:
            adir = os.path.join(jobs, job_id, 'actions')
            if not os.path.isdir(adir):
                continue
            recs = sorted(f for f in os.listdir(adir) if f.endswith('.json'))
            if not recs:
                continue
            try:
                with open(os.path.join(adir, recs[-1])) as f:
                    rec = json.load(f)
            except (OSError, ValueError):
                continue
            proc = RUNNING.get(job_id)
            if proc is not None and proc.pid == rec.get('pid'):
                code = proc.poll()
                rec['running'] = code is None
                if code is not None:
                    rec['exit'] = code
            else:
                rec['running'] = rec.get('exit') is None and pid_alive(rec.get('pid'))
            out[job_id] = rec
        return out

    def start(self, job_id, action, note):
        jd = self.job_dir(job_id)
        if not jd:
            return 404, {'error': 'job não encontrado'}
        if action not in ALLOWED:
            return 400, {'error': 'ação inválida'}
        try:
            with open(os.path.join(jd, 'job.json')) as f:
                status = json.load(f).get('status')
        except (OSError, ValueError):
            return 500, {'error': 'job.json ilegível'}
        if status not in ALLOWED[action]:
            return 409, {'error': f'o job está em "{status}"; {action} só vale para {", ".join(sorted(ALLOWED[action]))}'}
        note = (note or '').strip()
        if action == 'rework':
            if not note:
                return 400, {'error': 'escreva o que deve ser ajustado'}
            if len(note) > MAX_NOTE:
                return 400, {'error': f'nota com mais de {MAX_NOTE} caracteres'}
        if action != 'cleanup' and not self.claude:
            return 503, {'error': 'CLI "claude" não encontrado no PATH (ou em FACTORY_CLAUDE_BIN)'}

        with LOCK:
            cur = self.actions().get(job_id)
            if cur and cur.get('running'):
                return 409, {'error': f'já existe um {cur.get("action")} rodando para este job', 'action': cur}
            if action == 'cleanup':
                cmd = ['bash', CLEANUP, self.root, job_id]
            else:
                prompt = f'/qubit approve {job_id}' if action == 'approve' else f'/qubit rework {job_id} {note}'
                cmd = [self.claude, *self.args, '-p', prompt]
            adir = self.record_path(jd)
            os.makedirs(adir, exist_ok=True)
            stamp = dt.datetime.now(dt.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
            base = f'{stamp}-{action}'
            log_path = os.path.join(adir, base + '.log')
            with open(log_path, 'w') as log:
                log.write(f'# {now_iso()} pelo painel: {" ".join(shlex.quote(c) for c in cmd)}\n\n')
                log.flush()
                proc = subprocess.Popen(cmd, cwd=self.root, stdin=subprocess.DEVNULL, stdout=log,
                                        stderr=subprocess.STDOUT, start_new_session=True)
            RUNNING[job_id] = proc
            rec = {'job': job_id, 'action': action, 'note': note if action == 'rework' else '',
                   'started': now_iso(), 'pid': proc.pid, 'exit': None,
                   'log': f'jobs/{job_id}/actions/{base}.log'}
            rec_path = os.path.join(adir, base + '.json')
            with open(rec_path, 'w') as f:
                json.dump(rec, f, ensure_ascii=False, indent=2)
            threading.Thread(target=self._wait, args=(proc, rec, rec_path), daemon=True).start()
        return 202, {**rec, 'running': True}

    @staticmethod
    def _wait(proc, rec, rec_path):
        rec = {**rec, 'exit': proc.wait(), 'ended': now_iso()}
        if rec['action'] == 'cleanup':
            # primeira linha do script (CLEANUP: DONE|PENDING|CLOSED|ERRO), depois do cabeçalho do log
            try:
                with open(os.path.join(os.path.dirname(rec_path), os.path.basename(rec_path)[:-5] + '.log')) as f:
                    rec['result'] = next((l.strip() for l in f if l.startswith('CLEANUP:')), '')
            except OSError:
                pass
        with LOCK:
            try:
                with open(rec_path, 'w') as f:
                    json.dump(rec, f, ensure_ascii=False, indent=2)
            except OSError:
                pass


class Handler(http.server.SimpleHTTPRequestHandler):
    factory: Factory = None

    def log_request(self, code='-', size='-'):
        # o painel consulta a cada 2 s: só registra o que não é leitura bem-sucedida
        if self.command != 'GET' or getattr(code, 'value', code) not in (200, 304):
            super().log_request(code, size)

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        super().end_headers()

    def _json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _local_host(self):
        host = (self.headers.get('Host') or '').lower()
        return host in {f'localhost:{self.factory.port}', f'127.0.0.1:{self.factory.port}', f'[::1]:{self.factory.port}'}

    def do_GET(self):
        path = self.path.split('?', 1)[0]
        if path.startswith('/api/'):
            if not self._local_host():
                return self._json(403, {'error': 'host não permitido'})
            if path == '/api/health':
                return self._json(200, {'ok': True, 'claude': bool(self.factory.claude),
                                        'args': self.factory.args, 'allowed': {k: sorted(v) for k, v in ALLOWED.items()}})
            if path == '/api/actions':
                return self._json(200, {'actions': self.factory.actions()})
            return self._json(404, {'error': 'rota desconhecida'})
        return super().do_GET()

    def do_POST(self):
        if self.path.split('?', 1)[0] != '/api/action':
            return self._json(404, {'error': 'rota desconhecida'})
        origin = self.headers.get('Origin') or ''
        if not self._local_host() or origin != f'http://{self.headers.get("Host", "").lower()}':
            return self._json(403, {'error': 'origem não permitida'})
        if (self.headers.get('Content-Type') or '').split(';')[0].strip() != 'application/json':
            return self._json(415, {'error': 'use application/json'})
        try:
            n = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            n = -1
        if n <= 0 or n > MAX_BODY:
            return self._json(413, {'error': 'corpo vazio ou grande demais'})
        try:
            data = json.loads(self.rfile.read(n))
            assert isinstance(data, dict)
        except (ValueError, AssertionError):
            return self._json(400, {'error': 'JSON inválido'})
        code, obj = self.factory.start(str(data.get('job', '')), str(data.get('action', '')), str(data.get('note', '')))
        self.log_message('ação %s %s -> %s', data.get('action'), data.get('job'), code)
        return self._json(code, obj)


def main():
    ap = argparse.ArgumentParser(description='Painel da fábrica com ações (approve/rework).')
    ap.add_argument('--port', type=int, default=8000)
    ap.add_argument('--dir', default='factory', help='pasta factory/ do projeto (padrão: ./factory)')
    a = ap.parse_args()
    if not os.path.isdir(a.dir):
        sys.exit(f'pasta não encontrada: {a.dir} (rode da raiz do projeto ou passe --dir)')
    fac = Factory(a.dir, a.port)
    Handler.factory = fac
    handler = functools.partial(Handler, directory=fac.dir)
    srv = http.server.ThreadingHTTPServer(('127.0.0.1', a.port), handler)
    print(f'Fábrica em http://127.0.0.1:{a.port}/office.html  (pasta {fac.dir})')
    print(f'Ações chamam: {fac.claude or "claude NÃO encontrado"} {" ".join(fac.args)} -p "/qubit ..."')
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
