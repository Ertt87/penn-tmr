# -*- coding: utf-8 -*-
"""Проверка сервера: обмен записями, история правок, выгрузка в Excel, импорт из книги.
Запуск:  python -X utf8 tests/test_server.py
"""
import json, os, sys, tempfile, threading, urllib.request, io, warnings
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..'))
os.environ['TMR_QUIET'] = '1'
tmp = tempfile.mkdtemp(prefix='tmr-test-')
os.environ['TMR_DATA_DIR'] = tmp
import server
from http.server import ThreadingHTTPServer

server.init_db()
httpd = ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
port = httpd.server_address[1]
threading.Thread(target=httpd.serve_forever, daemon=True).start()
base = 'http://127.0.0.1:%d' % port

def get(path):
    with urllib.request.urlopen(base + path, timeout=60) as r:
        return r.read()
def post(path, obj):
    req = urllib.request.Request(base + path, data=json.dumps(obj).encode('utf-8'), headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read().decode('utf-8'))

# 1. страница и статика
assert b'core.js' in get('/'), 'index'
assert b'sessionCalc' in get('/core.js')
try:
    get('/../server.py'); raise SystemExit('обход каталога не закрыт')
except urllib.error.HTTPError as e:
    assert e.code == 404
# 2. обмен
s0 = json.loads(get('/api/sync?since=0'))
assert s0['rev'] == 0 and s0['records'] == [] and len(s0['dbId']) >= 16, s0
info = json.loads(get('/api/info'))
assert info['version'] == '1.3' and info['dbId'] == s0['dbId'], info
try:
    get('/api/sync?since=abc'); raise SystemExit('некорректный since должен давать 400')
except urllib.error.HTTPError as e:
    assert e.code == 400
ses = {'date': '2026-11-24', 'group': 'ВР гр 6', 'loadNo': 1, 'kind': 'TMR', 'mixer': 'Миксер 1', 'dm': 46.5, 'ndf': 30,
       'createdAt': '2026-11-24T08:00:00', 'samples': [
           {'type': 'fresh', 'point': 1, 'w': [26, 212, 67, 178]}, {'type': 'fresh', 'point': 2, 'w': [25, 210, 70, 180]},
           {'type': 'ref', 'hours': 24, 'refpct': 3, 'w': [60, 190, 55, 150]}, {'type': 'fresh', 'point': 3, 'w': [10, None, 5, 5]}]}
r = post('/api/push', {'records': [{'id': 'a1', 'kind': 'session', 'data': ses, 'author': 'Тест'},
                                   {'id': 'i1', 'kind': 'intake', 'data': {'date': '2026-11-24', 'group': 'ВР гр 6', 'heads': 180, 'fed': 9400, 'dm': 46.5, 'ref': 250}},
                                   {'id': 'settings', 'kind': 'settings', 'data': {'groups': ['ВР гр 6'], 'mixers': ['Миксер 1'], 'opers': [], 'activeNorm': 'TMR — Miner Institute', 'p': {'cvTarget': 3}}},
                                   {'id': 'x', 'kind': 'чужое', 'data': {}}]})
assert r['rev'] == 3 and len(r['saved']) == 3, r
s = json.loads(get('/api/sync?since=0'))
assert s['rev'] == 3 and [x['id'] for x in s['records']] == ['a1', 'i1', 'settings']
# промывка навоза — новый вид записи; добавляем через тот же обмен (ревизии дальше не сверяем по номеру)
rm = post('/api/push', {'records': [{'id': 'm1', 'kind': 'manure', 'data': {'date': '2026-11-25', 'group': 'ВР гр 6', 'w': [30, 50, 120],
                                     'starch': 4.2, 'cows': 12, 'marks': {'grainWhole': True, 'mucin': True}}},
                                    {'id': 'm2', 'kind': 'manure', 'data': {'date': '2026-11-26', 'group': 'ВР гр 6', 'w': [10, None, 100]}}]})
assert len(rm['saved']) == 2 and server.all_records('manure')[0]['data']['w'] == [30, 50, 120]
with server.db() as con:
    con.execute("delete from rec where kind = 'manure'")          # вернуть ревизии к виду, который ждут проверки ниже
MANURE = [{'id': 'm1', 'kind': 'manure', 'data': {'date': '2026-11-25', 'group': 'ВР гр 6', 'w': [30, 50, 120], 'starch': 4.2, 'cows': 12,
                                                    'marks': {'grainWhole': True, 'mucin': True}}},
          {'id': 'm2', 'kind': 'manure', 'data': {'date': '2026-11-26', 'group': 'ВР гр 6', 'w': [10, None, 100]}}]
assert s['records'][0]['data']['group'] == 'ВР гр 6' and s['records'][0]['author'] == 'Тест'
# повтор без изменений не плодит версии
assert post('/api/push', {'records': [{'id': 'a1', 'kind': 'session', 'data': ses}]})['rev'] == 3
# правка: новая версия, старая — в history
ses2 = dict(ses, comment='правка')
assert post('/api/push', {'records': [{'id': 'a1', 'kind': 'session', 'data': ses2}]})['rev'] == 4
assert [x['id'] for x in json.loads(get('/api/sync?since=3'))['records']] == ['a1']
with server.db() as con:
    assert con.execute('select count(*) from history').fetchone()[0] == 1
# 2а. история правок, корзина и восстановление
hist = json.loads(get('/api/history?id=a1'))
assert len(hist['versions']) == 1 and hist['versions'][0]['rev'] == 1 and 'comment' not in hist['versions'][0]['data'], hist
res_hist = post('/api/restore', {'id': 'a1', 'rev': 1, 'author': 'Редактор'})
assert res_hist['ok'] is True and 'comment' not in res_hist['record']['data']
assert post('/api/push', {'records': [{'id': 'a1', 'kind': 'session', 'data': ses2}]})['rev'] == res_hist['rev'] + 1
# 3. выгрузка в Excel
import openpyxl
warnings.filterwarnings('ignore')
rev_before = json.loads(get('/api/sync?since=0'))['rev']
post('/api/push', {'records': MANURE})
wb = openpyxl.load_workbook(io.BytesIO(get('/api/export.xlsx')))
Mn = wb['Навоз']
assert [Mn.cell(4, c).value for c in (2, 3, 4, 5, 6, 7, 8)] == ['ВР гр 6', 30, 50, 120, 4.2, 'целое зерно, слизь', 12], [Mn.cell(4, c).value for c in range(1, 10)]
assert Mn.cell(5, 2).value is None, 'неполная промывка не должна попасть в книгу'
assert [Mn['C2'].value, Mn['E2'].value, Mn['G2'].value, Mn['I2'].value] == [10, 20, 50, 3]
post('/api/push', {'records': [dict(m, deleted=True) for m in MANURE]})
J = wb['Журнал']
rows = [[J.cell(r, c).value for c in range(1, 10)] for r in range(4, 8)]
assert rows[0][1] == 'ВР гр 6' and rows[0][3] == 'Свежий TMR' and rows[0][5:9] == [26, 212, 67, 178], rows[0]
assert rows[2][3] == 'Остатки' and J.cell(6, 20).value == 24 and J.cell(6, 21).value == 3, rows[2]
assert rows[3][0] is None, 'неполная проба не должна попасть в книгу'
assert J.cell(4, 22).value == 'Миксер 1' and J.cell(4, 24).value == 46.5
P = wb['Потребление']
assert [P.cell(4, c).value for c in (2, 3, 4, 5, 6)] == ['ВР гр 6', 180, 9400, 46.5, 250]
N = wb['Настройки']
assert N['B11'].value == 'TMR — Miner Institute' and N['B21'].value == 3 and N['B22'].value == 5, (N['B11'].value, N['B21'].value)
# 4. удаление, корзина и восстановление
post('/api/push', {'records': [{'id': 'i1', 'kind': 'intake', 'data': {}, 'deleted': True}]})
assert server.all_records('intake') == []
trash = json.loads(get('/api/trash'))
assert any(x['id'] == 'i1' and x['deleted'] for x in trash['records']), trash
restored = post('/api/restore', {'id': 'i1', 'author': 'Админ'})
assert restored['ok'] is True and len(server.all_records('intake')) == 1
post('/api/push', {'records': [{'id': 'i1', 'kind': 'intake', 'data': {}, 'deleted': True}]})
assert server.all_records('intake') == []
# 5. Telegram без настройки — понятный отказ
try:
    post('/api/telegram', {'text': 'x'}); raise SystemExit('ожидался отказ')
except urllib.error.HTTPError as e:
    assert e.code == 400 and 'config.json' in json.loads(e.read().decode('utf-8'))['error']
# 5а. бот: запрос уходит туда и в том виде, как ждёт Telegram (проверка на локальной заглушке, не на настоящем Telegram)
from http.server import BaseHTTPRequestHandler
seen = {}
class Stub(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        seen['path'] = self.path; seen['ctype'] = self.headers.get('Content-Type'); seen['body'] = self.rfile.read(int(self.headers['Content-Length']))
        if b'trigger-400' in seen['body']:
            out = b'{"ok": false, "description": "Bad Request: chat not found"}'
            self.send_response(400); self.send_header('Content-Length', str(len(out))); self.end_headers(); self.wfile.write(out)
            return
        out = b'{"ok": true}'
        self.send_response(200); self.send_header('Content-Length', str(len(out))); self.end_headers(); self.wfile.write(out)
stub = ThreadingHTTPServer(('127.0.0.1', 0), Stub)
threading.Thread(target=stub.serve_forever, daemon=True).start()
server.CONFIG['telegram'] = {'token': 'TEST-KEY', 'chat_id': '-100123', 'api_base': 'http://127.0.0.1:%d' % stub.server_address[1]}
png = bytes([137, 80, 78, 71, 13, 10, 26, 10]) + b'0' * 64
import base64
assert post('/api/telegram', {'text': 'Просев TMR · итог', 'png': 'data:image/png;base64,' + base64.b64encode(png).decode()}) == {'ok': True}
assert seen['path'] == '/botTEST-KEY/sendPhoto' and seen['ctype'].startswith('multipart/form-data'), seen['path']
assert png in seen['body'] and 'Просев TMR · итог'.encode('utf-8') in seen['body'] and b'-100123' in seen['body']
assert post('/api/telegram', {'text': 'только текст'}) == {'ok': True} and seen['path'] == '/botTEST-KEY/sendMessage'
try:
    post('/api/telegram', {'text': 'trigger-400'}); raise SystemExit('ожидалась ошибка Telegram')
except urllib.error.HTTPError as e:
    err_msg = json.loads(e.read().decode('utf-8'))['error']
    assert 'chat not found' in err_msg, err_msg
assert json.loads(get('/api/info'))['telegram'] is True
stub.shutdown()
# 5б. копия генератора в папке приложения не отстала от основной
root_gen = os.path.join(HERE, '..', '..', 'build_journal.py')
if os.path.exists(root_gen) and os.path.exists(os.path.join(HERE, '..', 'build_journal.py')):
    assert open(root_gen, 'rb').read() == open(os.path.join(HERE, '..', 'build_journal.py'), 'rb').read(), 'app/build_journal.py отличается от ../build_journal.py'
# 6. импорт из демо-книги в чистую базу
import shutil
httpd.shutdown()
tmp2 = tempfile.mkdtemp(prefix='tmr-test-')
server.DATA, server.DB_PATH = tmp2, os.path.join(tmp2, 'tmr.sqlite')
server.init_db()
server.import_book(os.path.join(HERE, '..', '..', 'Журнал просевов TMR (демо).xlsx'))
ss = server.all_records('session')
assert len(ss) == 15 and len(server.all_records('intake')) == 122, (len(ss), len(server.all_records('intake')))
mm = server.all_records('manure')
assert len(mm) == 3 and mm[0]['data']['w'] == [44, 50, 106] and mm[0]['data']['marks'] == {'grainCracked': True, 'longFiber': True}, mm[0]['data']
imp_st = server.all_records('settings')[0]['data']
assert imp_st.get('activeNorm') == 'TMR — Penn State' and len(imp_st.get('p', {}).get('d', [])) == 4 and imp_st.get('m', {}).get('botMin') == 50, imp_st
first = [x['data'] for x in ss if x['data']['date'] == '2026-09-07'][0]
assert len(first['samples']) == 11 and first['samples'][-1]['type'] == 'ref' and first['mixer'] == 'Миксер 1'
print('server tests OK')
shutil.rmtree(tmp, ignore_errors=True); shutil.rmtree(tmp2, ignore_errors=True)
