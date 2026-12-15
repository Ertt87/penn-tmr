# -*- coding: utf-8 -*-
"""Проверка и безопасное самообновление TMR.exe через GitHub Releases."""
import base64
import datetime
import hashlib
import hmac
import json
import os
import re
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from srv import backups, state

DEFAULT_REPO = 'Ertt87/penn-tmr'
DEFAULT_API_BASE = 'https://api.github.com'
CACHE_TTL_SEC = 300.0
MIN_EXE_BYTES = 2 * 1024 * 1024
MAX_EXE_BYTES = 200 * 1024 * 1024

_SEMVER_RE = re.compile(r'^[vV]?(\d+)\.(\d+)(?:\.(\d+))?$')
_REPO_RE = re.compile(r'^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$')
_SHA256_RE = re.compile(r'(?:sha256:)?([0-9a-fA-F]{64})')

_CACHE_LOCK = threading.Lock()
_CHECK_CACHE = {'key': None, 'ts': 0.0, 'data': None}


def clear_cache():
    """Сбрасывает кэш последней проверки обновлений."""
    with _CACHE_LOCK:
        _CHECK_CACHE['key'] = None
        _CHECK_CACHE['ts'] = 0.0
        _CHECK_CACHE['data'] = None


def get_cached_status():
    """Возвращает пассивный статус последнего известного релиза без сетевых вызовов."""
    with _CACHE_LOCK:
        data = _CHECK_CACHE.get('data')
        if not isinstance(data, dict):
            return {'updateAvailable': False, 'latestVersion': '', 'releaseUrl': '', 'checkedAt': ''}
        return {
            'updateAvailable': bool(data.get('updateAvailable')),
            'latestVersion': str(data.get('latestVersion') or ''),
            'releaseUrl': str(data.get('releaseUrl') or ''),
            'checkedAt': str(data.get('checkedAt') or ''),
        }


def start_background_check_loop(stop_event):
    """Тихая фоновая проверка новых релизов GitHub раз в 24 часа без влияния на старт."""
    if stop_event.wait(8):
        return
    while True:
        try:
            check_update(force=False)
        except Exception:
            pass
        if stop_event.wait(86400):
            return


def parse_version(raw):
    """Разбирает тег/версию вида v2.3.1 или 2.3 в кортеж (major, minor, patch); пререлизы отклоняются."""
    txt = str(raw or '').strip()
    m = _SEMVER_RE.match(txt)
    if not m:
        return None
    return (int(m.group(1)), int(m.group(2)), int(m.group(3) or 0))


def normalize_version(raw):
    """Возвращает каноничную строку X.Y.Z или пустую строку, если версия нераспознана."""
    ver = parse_version(raw)
    return ('%d.%d.%d' % ver) if ver is not None else ''


def is_newer_version(candidate, current):
    """Возвращает True, если candidate строго новее current по semver."""
    c_ver = parse_version(candidate)
    cur_ver = parse_version(current)
    return bool(c_ver is not None and cur_ver is not None and c_ver > cur_ver)


def _update_cfg():
    raw = state.CONFIG.get('update')
    return raw if isinstance(raw, dict) else {}


def public_repo_slug():
    """Возвращает безопасный slug репозитория owner/name для клиента и GitHub API."""
    slug = str(_update_cfg().get('repo') or DEFAULT_REPO).strip()
    return slug if _REPO_RE.match(slug) else DEFAULT_REPO


def _api_base_url():
    base = str(_update_cfg().get('api_base') or DEFAULT_API_BASE).strip().rstrip('/')
    return base or DEFAULT_API_BASE


def _is_local_test_api(api_base):
    parsed = urllib.parse.urlparse(str(api_base or ''))
    return parsed.scheme == 'http' and (parsed.hostname or '').lower() in ('127.0.0.1', 'localhost')


def _allowed_host(host, allow_local=False):
    h = str(host or '').strip().lower()
    if not h:
        return False
    if allow_local and h in ('127.0.0.1', 'localhost'):
        return True
    return h in ('api.github.com', 'github.com') or h.endswith('.githubusercontent.com') or h.endswith('.githubassets.com')


def _validate_url(raw_url, allow_local=False):
    """Проверяет схему и хост источника обновлений, предотвращая подмену адреса и редиректов."""
    parsed = urllib.parse.urlparse(str(raw_url or '').strip())
    host = (parsed.hostname or '').lower()
    if allow_local and parsed.scheme == 'http' and host in ('127.0.0.1', 'localhost'):
        return parsed.geturl()
    if parsed.scheme == 'https' and _allowed_host(host, allow_local=False):
        return parsed.geturl()
    raise state.HttpError('Недопустимый адрес источника обновления', 502)


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Проверяет хост каждого редиректа и убирает Authorization при уходе на CDN."""

    def __init__(self, allow_local=False):
        super().__init__()
        self.allow_local = bool(allow_local)

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        _validate_url(newurl, allow_local=self.allow_local)
        next_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        if next_req is None:
            return None
        old_host = (urllib.parse.urlparse(req.full_url).hostname or '').lower()
        new_host = (urllib.parse.urlparse(newurl).hostname or '').lower()
        if new_host != old_host:
            for hdr_name in ('Authorization', 'authorization'):
                if next_req.has_header(hdr_name):
                    next_req.remove_header(hdr_name)
        return next_req


def _build_opener(allow_local=False):
    handlers = [_SafeRedirectHandler(allow_local=allow_local)]
    if allow_local:
        handlers.append(urllib.request.ProxyHandler({}))
    return urllib.request.build_opener(*handlers)


def can_self_update():
    """True только для собранного Windows-приложения TMR.exe."""
    return bool(state.FROZEN and os.name == 'nt')


def _extract_sha256_text(text):
    m = _SHA256_RE.search(str(text or ''))
    return m.group(1).lower() if m else ''


def _github_headers(accept='application/vnd.github+json'):
    hdrs = {
        'Accept': accept,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'TMRSieve/' + str(state.VERSION),
    }
    tok = str(_update_cfg().get('token') or '').strip()
    if tok:
        hdrs['Authorization'] = 'Bearer ' + tok
    return hdrs


def _safe_release_html_url(raw_url, repo_slug, allow_local=False):
    try:
        return _validate_url(raw_url, allow_local=allow_local)
    except state.HttpError:
        return 'https://github.com/%s/releases' % repo_slug


def _fetch_latest_release():
    """Запрашивает /repos/<repo>/releases/latest с GitHub API и разбирает метаданные релиза."""
    repo = public_repo_slug()
    api_base = _api_base_url()
    allow_local = _is_local_test_api(api_base)
    api_url = _validate_url('%s/repos/%s/releases/latest' % (api_base, repo), allow_local=allow_local)
    opener = _build_opener(allow_local=allow_local)
    req = urllib.request.Request(api_url, headers=_github_headers())
    try:
        with opener.open(req, timeout=15) as resp:
            payload = json.loads(resp.read(1024 * 1024).decode('utf-8'))
    except urllib.error.HTTPError as e:
        if e.code in (403, 429):
            raise state.HttpError('Превышен лимит запросов к GitHub API — повторите проверку позже', 502)
        if e.code == 404:
            raise state.HttpError('Опубликованные релизы на GitHub не найдены (%s)' % repo, 502)
        raise state.HttpError('GitHub вернул ошибку HTTP %d при проверке обновлений' % e.code, 502)
    except state.HttpError:
        raise
    except Exception as e:
        raise state.HttpError('Нет связи с GitHub: %s' % e, 502)

    if not isinstance(payload, dict):
        raise state.HttpError('Некорректный ответ GitHub Releases API', 502)

    tag_name = str(payload.get('tag_name') or '').strip()
    latest_ver = normalize_version(tag_name)
    is_stable = not bool(payload.get('draft') or payload.get('prerelease'))
    if not is_stable or not latest_ver:
        raise state.HttpError('Последний релиз на GitHub не является стабильной версией', 502)

    exe_asset = None
    sha_asset = None
    for a in (payload.get('assets') or []):
        if not isinstance(a, dict):
            continue
        nm = str(a.get('name') or '').strip().lower()
        if nm == 'tmr.exe' and exe_asset is None:
            exe_asset = a
        elif nm == 'tmr.exe.sha256' and sha_asset is None:
            sha_asset = a

    asset_url = ''
    asset_name = ''
    asset_size = 0
    asset_sha256 = ''
    if exe_asset:
        raw_dl = str(exe_asset.get('browser_download_url') or '').strip()
        if raw_dl:
            asset_url = _validate_url(raw_dl, allow_local=allow_local)
            asset_name = str(exe_asset.get('name') or 'TMR.exe')
            try:
                asset_size = int(exe_asset.get('size') or 0)
            except (TypeError, ValueError):
                asset_size = 0
            asset_sha256 = _extract_sha256_text(exe_asset.get('digest'))

    sha_url = ''
    if sha_asset and sha_asset.get('browser_download_url'):
        sha_url = _validate_url(str(sha_asset.get('browser_download_url')), allow_local=allow_local)

    is_newer = is_newer_version(latest_ver, state.VERSION)
    has_exe = bool(asset_url)
    notes = str(payload.get('body') or '').strip()
    if len(notes) > 4000:
        notes = notes[:3997] + '…'

    public_info = {
        'currentVersion': state.VERSION,
        'latestVersion': latest_ver,
        'tagName': tag_name,
        'releaseName': str(payload.get('name') or tag_name).strip(),
        'releaseNotes': notes,
        'releaseUrl': _safe_release_html_url(payload.get('html_url'), repo, allow_local=allow_local),
        'publishedAt': str(payload.get('published_at') or ''),
        'assetName': asset_name,
        'assetSize': asset_size,
        'assetSha256': asset_sha256,
        'hasSha256': bool(asset_sha256 or sha_url),
        'hasExeAsset': has_exe,
        'isNewerTag': bool(is_newer),
        'updateAvailable': bool(is_newer and has_exe),
        'canSelfUpdate': can_self_update(),
        'mode': 'exe' if state.FROZEN else 'source',
        'repo': repo,
        'checkedAt': datetime.datetime.now().isoformat(timespec='seconds'),
    }
    return public_info, asset_url, sha_url, allow_local


def check_update(force=False):
    """Проверяет наличие нового релиза на GitHub (с кэшем на 5 минут, если force=False)."""
    repo = public_repo_slug()
    api_base = _api_base_url()
    cache_key = (repo, api_base, state.VERSION)
    now = time.monotonic()
    if not force:
        with _CACHE_LOCK:
            if _CHECK_CACHE['key'] == cache_key and _CHECK_CACHE['data'] is not None and (now - _CHECK_CACHE['ts']) < CACHE_TTL_SEC:
                cached = dict(_CHECK_CACHE['data'])
                cached['canSelfUpdate'] = can_self_update()
                return cached
    public_info, _, _, _ = _fetch_latest_release()
    with _CACHE_LOCK:
        _CHECK_CACHE['key'] = cache_key
        _CHECK_CACHE['ts'] = time.monotonic()
        _CHECK_CACHE['data'] = dict(public_info)
    return public_info


def validate_pe_executable(path):
    """Проверяет размер и заголовок Windows PE (.exe), исключая HTML-заглушки и битые файлы."""
    if not path or not os.path.isfile(path):
        raise state.HttpError('Скачанный файл обновления не найден', 502)
    size = os.path.getsize(path)
    if size < MIN_EXE_BYTES or size > MAX_EXE_BYTES:
        raise state.HttpError('Неожиданный размер файла TMR.exe (%d байт)' % size, 502)
    try:
        with open(path, 'rb') as f:
            dos = f.read(64)
            if len(dos) < 64 or dos[:2] != b'MZ':
                raise state.HttpError('Скачанный файл не является приложением Windows (отсутствует MZ)', 502)
            pe_offset = struct.unpack_from('<I', dos, 0x3C)[0]
            if pe_offset < 64 or pe_offset > size - 6:
                raise state.HttpError('Повреждён заголовок PE в скачанном TMR.exe', 502)
            f.seek(pe_offset)
            pe_hdr = f.read(6)
            if len(pe_hdr) < 6 or pe_hdr[:4] != b'PE\x00\x00':
                raise state.HttpError('Скачанный файл повреждён (нет сигнатуры PE)', 502)
            machine = struct.unpack_from('<H', pe_hdr, 4)[0]
            if machine not in (0x8664, 0x014C, 0xAA64):
                raise state.HttpError('Неподдерживаемая архитектура TMR.exe (0x%04X)' % machine, 502)
    except state.HttpError:
        raise
    except OSError as e:
        raise state.HttpError('Не удалось проверить файл обновления: %s' % e, 502)


def _fetch_sha256_asset(sha_url, allow_local=False):
    opener = _build_opener(allow_local=allow_local)
    req = urllib.request.Request(sha_url, headers=_github_headers(accept='text/plain, application/octet-stream'))
    try:
        with opener.open(req, timeout=15) as resp:
            raw = resp.read(2048).decode('utf-8', errors='replace')
    except Exception as e:
        raise state.HttpError('Не удалось скачать контрольную сумму SHA-256: %s' % e, 502)
    digest = _extract_sha256_text(raw)
    if not digest:
        raise state.HttpError('Файл контрольной суммы SHA-256 имеет неверный формат', 502)
    return digest


def _check_dir_writable(target_dir):
    probe = os.path.join(target_dir, '.tmr_upd_probe_%d' % os.getpid())
    try:
        os.makedirs(target_dir, exist_ok=True)
        with open(probe, 'wb') as f:
            f.write(b'ok')
        os.remove(probe)
    except OSError as e:
        raise state.HttpError(
            'Нет прав на запись в папку программы (%s): %s. '
            'Перенесите TMR.exe в обычную папку (например, Документы или на Рабочий стол).' % (target_dir, e),
            403,
        )


def stage_verified_update(target_exe_path, expected_version=''):
    """Скачивает TMR.exe во временный файл рядом с target_exe_path, проверяет размер/SHA-256/PE и создаёт бэкап БД."""
    target_abs = os.path.abspath(target_exe_path)
    target_dir = os.path.dirname(target_abs)
    _check_dir_writable(target_dir)

    public_info, asset_url, sha_url, allow_local = _fetch_latest_release()
    if not public_info['isNewerTag']:
        raise state.HttpError('Уже установлена актуальная версия v%s' % state.VERSION, 400)
    if not public_info['updateAvailable'] or not asset_url:
        raise state.HttpError('В релизе v%s на GitHub отсутствует файл TMR.exe' % public_info['latestVersion'], 502)
    if expected_version:
        exp_norm = normalize_version(expected_version)
        if not exp_norm or exp_norm != public_info['latestVersion']:
            raise state.HttpError(
                'На GitHub появилась версия v%s (ожидалась v%s). Обновите проверку.' % (public_info['latestVersion'], expected_version),
                409,
            )

    expected_sha = public_info.get('assetSha256') or ''
    if not expected_sha and sha_url:
        expected_sha = _fetch_sha256_asset(sha_url, allow_local=allow_local)

    tmp_dl = '%s.download.%d.%d' % (target_abs, os.getpid(), threading.get_ident())
    staged_path = target_abs + '.new'
    opener = _build_opener(allow_local=allow_local)
    req = urllib.request.Request(asset_url, headers=_github_headers(accept='application/octet-stream'))
    total_read = 0
    hasher = hashlib.sha256()
    try:
        try:
            with opener.open(req, timeout=90) as resp, open(tmp_dl, 'wb') as out:
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    total_read += len(chunk)
                    if total_read > MAX_EXE_BYTES:
                        raise state.HttpError('Размер файла обновления превышает допустимый лимит', 502)
                    hasher.update(chunk)
                    out.write(chunk)
        except state.HttpError:
            raise
        except Exception as e:
            raise state.HttpError('Не удалось скачать TMR.exe с GitHub: %s' % e, 502)

        exp_size = int(public_info.get('assetSize') or 0)
        if exp_size > 0 and total_read != exp_size:
            raise state.HttpError(
                'Скачанный TMR.exe неполный (%d из %d байт)' % (total_read, exp_size),
                502,
            )
        actual_sha = hasher.hexdigest().lower()
        if expected_sha and not hmac.compare_digest(actual_sha, expected_sha):
            raise state.HttpError('Контрольная сумма SHA-256 скачанного TMR.exe не совпадает', 502)

        validate_pe_executable(tmp_dl)
        os.replace(tmp_dl, staged_path)
    except Exception:
        if os.path.exists(tmp_dl):
            try:
                os.remove(tmp_dl)
            except OSError:
                pass
        raise

    bk_name = ''
    try:
        with state.LOCK:
            bk_path = backups.backup_db(prefix='tmr-premigrate', force=True)
            bk_name = os.path.basename(bk_path) if bk_path else ''
    except Exception as e:
        if os.path.exists(staged_path):
            try:
                os.remove(staged_path)
            except OSError:
                pass
        raise state.HttpError('Не удалось создать резервную копию базы перед обновлением: %s' % e, 500)

    return {
        'info': public_info,
        'stagedPath': staged_path,
        'backupName': bk_name,
        'sha256': actual_sha,
    }


def _build_restart_args(launch_args):
    """Собирает аргументы запуска нового TMR.exe без открытия повторной вкладки браузера."""
    preserved = []
    i = 0
    while i < len(launch_args):
        a = launch_args[i]
        if a in ('--port', '--data'):
            if i + 1 < len(launch_args):
                preserved.extend([a, launch_args[i + 1]])
                i += 2
                continue
        elif a in ('--no-tray', '--tray'):
            preserved.append(a)
        i += 1
    if '--no-browser' not in preserved:
        preserved.append('--no-browser')
    return preserved


def _powershell_helper_script():
    return r"""
$target = $env:TMR_UPD_TARGET
$staged = $env:TMR_UPD_STAGED
$oldPid = [int]$env:TMR_UPD_PID
$updPort = $env:TMR_UPD_PORT
$argsList = @()
if ($env:TMR_UPD_ARGS_JSON) {
    $parsed = ConvertFrom-Json -InputObject $env:TMR_UPD_ARGS_JSON
    if ($parsed -is [System.Array]) { $argsList = @($parsed) }
    elseif ($parsed) { $argsList = @([string]$parsed) }
}
$backup = "$target.old"
for ($i = 0; $i -lt 75; $i++) {
    if (-not (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 400
}
$movedOld = $false
for ($i = 0; $i -lt 30; $i++) {
    try {
        if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue }
        if (Test-Path -LiteralPath $target) {
            Move-Item -LiteralPath $target -Destination $backup -Force -ErrorAction Stop
            $movedOld = $true
        }
        break
    } catch {
        Start-Sleep -Milliseconds 400
    }
}
$swapped = $false
for ($i = 0; $i -lt 15; $i++) {
    try {
        Move-Item -LiteralPath $staged -Destination $target -Force -ErrorAction Stop
        $swapped = $true
        break
    } catch {
        Start-Sleep -Milliseconds 300
    }
}
if (-not $swapped) {
    if ($movedOld -and (Test-Path -LiteralPath $backup) -and (-not (Test-Path -LiteralPath $target))) {
        try { Move-Item -LiteralPath $backup -Destination $target -Force -ErrorAction SilentlyContinue } catch {}
    }
    $logDir = Join-Path (Split-Path -Parent $target) "data"
    if (Test-Path -LiteralPath $logDir) {
        $msg = "[$(Get-Date -Format s)] Update swap failed for $target`r`n"
        Add-Content -LiteralPath (Join-Path $logDir "update.log") -Value $msg -Encoding UTF8 -ErrorAction SilentlyContinue
    }
}
Remove-Item Env:TMR_UPD_TARGET -ErrorAction SilentlyContinue
Remove-Item Env:TMR_UPD_STAGED -ErrorAction SilentlyContinue
Remove-Item Env:TMR_UPD_PID -ErrorAction SilentlyContinue
Remove-Item Env:TMR_UPD_PORT -ErrorAction SilentlyContinue
Remove-Item Env:TMR_UPD_ARGS_JSON -ErrorAction SilentlyContinue
Remove-Item Env:_MEIPASS2 -ErrorAction SilentlyContinue
$env:PYINSTALLER_RESET_ENVIRONMENT = "1"
$workDir = Split-Path -Parent $target
$proc = $null
if ($argsList.Count -gt 0) {
    $proc = Start-Process -FilePath $target -ArgumentList $argsList -WorkingDirectory $workDir -PassThru
} else {
    $proc = Start-Process -FilePath $target -WorkingDirectory $workDir -PassThru
}
$startedOk = $false
$crashedEarly = $false
for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 500
    if ($proc -and $proc.HasExited) {
        $crashedEarly = $true
        break
    }
    if ($updPort) {
        try {
            $resp = Invoke-RestMethod -Uri ("http://127.0.0.1:" + $updPort + "/api/info") -TimeoutSec 2 -ErrorAction Stop
            if ($resp -and $resp.version) {
                $startedOk = $true
                break
            }
        } catch {}
    }
}
if ($crashedEarly -and (Test-Path -LiteralPath $backup)) {
    try {
        if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue }
        Move-Item -LiteralPath $backup -Destination $target -Force -ErrorAction Stop
        $logDir = Join-Path (Split-Path -Parent $target) "data"
        if (Test-Path -LiteralPath $logDir) {
            $msg = "[$(Get-Date -Format s)] Rolled back to previous TMR.exe after startup failure`r`n"
            Add-Content -LiteralPath (Join-Path $logDir "update.log") -Value $msg -Encoding UTF8 -ErrorAction SilentlyContinue
        }
        if ($argsList.Count -gt 0) {
            Start-Process -FilePath $target -ArgumentList $argsList -WorkingDirectory $workDir
        } else {
            Start-Process -FilePath $target -WorkingDirectory $workDir
        }
    } catch {}
} elseif ((-not $crashedEarly) -and (Test-Path -LiteralPath $backup)) {
    Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue
}
""".strip()


def _spawn_windows_swap_helper(target_exe, staged_path, restart_args):
    """Запускает фоновый PowerShell-помощник, который заменит TMR.exe после выхода процесса и перезапустит его."""
    sys_root = os.environ.get('SystemRoot') or r'C:\Windows'
    ps_exe = os.path.join(sys_root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    if not os.path.isfile(ps_exe):
        ps_exe = 'powershell.exe'
    encoded = base64.b64encode(_powershell_helper_script().encode('utf-16-le')).decode('ascii')

    env = os.environ.copy()
    # Критично для PyInstaller --onefile: сбрасываем _MEIPASS2 дочернего процесса
    env.pop('_MEIPASS2', None)
    env['PYINSTALLER_RESET_ENVIRONMENT'] = '1'
    env['TMR_UPD_TARGET'] = os.path.abspath(target_exe)
    env['TMR_UPD_STAGED'] = os.path.abspath(staged_path)
    env['TMR_UPD_PID'] = str(os.getpid())
    env['TMR_UPD_PORT'] = str(int(state.NET_INFO.get('port') or state.CONFIG.get('port') or 8090))
    env['TMR_UPD_ARGS_JSON'] = json.dumps(list(restart_args), ensure_ascii=False)

    flags = getattr(subprocess, 'CREATE_NO_WINDOW', 0x08000000) | getattr(subprocess, 'CREATE_NEW_PROCESS_GROUP', 0x00000200)
    subprocess.Popen(
        [ps_exe, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
        cwd=os.path.dirname(os.path.abspath(target_exe)),
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        close_fds=True,
        creationflags=flags,
    )


def apply_update(expected_version=''):
    """Выполняет скачивание, проверку, бэкап базы, запуск замены TMR.exe и плавный останов текущего сервера."""
    if not state.UPDATE_LOCK.acquire(blocking=False):
        raise state.HttpError('Обновление уже выполняется', 409)
    restarting = False
    try:
        if not can_self_update():
            raise state.HttpError(
                'Автоматическая замена доступна только в установленной версии TMR.exe для Windows. '
                'При запуске из исходного кода скачайте релиз на GitHub или выполните git pull.',
                400,
            )
        target_exe = os.path.abspath(sys.executable)
        staged = stage_verified_update(target_exe, expected_version=expected_version)
        restart_args = _build_restart_args(state.LAUNCH_ARGS)
        _spawn_windows_swap_helper(target_exe, staged['stagedPath'], restart_args)

        hook = state.SHUTDOWN_HOOK
        if callable(hook):
            t = threading.Timer(0.45, hook)
            t.daemon = True
            t.start()
        restarting = True
        return {
            'ok': True,
            'restarting': True,
            'targetVersion': staged['info']['latestVersion'],
            'backupCreated': staged['backupName'],
        }
    finally:
        if not restarting:
            state.UPDATE_LOCK.release()
