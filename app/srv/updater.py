# -*- coding: utf-8 -*-
"""Проверка и безопасное самообновление TMR.exe через GitHub Releases."""
import base64
import datetime
import hashlib
import hmac
import json
import os
import re
import secrets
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
_STARTUP_KEY = os.environ.pop('TMR_UPDATE_STARTUP_KEY', '')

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


def startup_proof(address, challenge):
    """Подтверждает локальному помощнику запуск TMR с ключом этой попытки."""
    if (address not in ('127.0.0.1', '::1')
            or not re.fullmatch(r'[0-9a-f]{64}', _STARTUP_KEY)
            or not re.fullmatch(r'[0-9a-f]{32}', challenge or '')):
        return ''
    return hmac.new(_STARTUP_KEY.encode('ascii'), challenge.encode('ascii'), hashlib.sha256).hexdigest()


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


def stage_verified_update(target_exe_path, expected_version='', *, staged_path=None):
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
    if staged_path is None:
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
$ErrorActionPreference = 'Stop'
$target = $env:TMR_UPD_TARGET
$staged = $env:TMR_UPD_STAGED
$oldPid = [int]$env:TMR_UPD_PID
$oldPort = [int]$env:TMR_UPD_PORT
$launchArguments = $env:TMR_UPD_ARGS
$expectedVersion = $env:TMR_UPD_VERSION
$startupKey = $env:TMR_UPD_KEY
$dataDir = $env:TMR_UPD_DATA
$backup = "$target.old"
$workDir = Split-Path -Parent $target
Get-ChildItem Env:TMR_UPD_* | Remove-Item
Remove-Item Env:TMR_UPDATE_STARTUP_KEY -ErrorAction SilentlyContinue
Remove-Item Env:_MEIPASS2 -ErrorAction SilentlyContinue
$env:PYINSTALLER_RESET_ENVIRONMENT = '1'

function Write-UpdateLog($message) {
    try {
        Add-Content -LiteralPath (Join-Path $dataDir 'update.log') -Value "[$(Get-Date -Format s)] $message" -Encoding UTF8
    } catch {}
}

function Test-TargetRunning {
    $name = [IO.Path]::GetFileNameWithoutExtension($target)
    foreach ($process in [Diagnostics.Process]::GetProcessesByName($name)) {
        try {
            if ($process.HasExited) { continue }
            $image = $process.MainModule.FileName
            if (-not $image -or $image -ieq $target) { return $true }
        } catch {
            # При недоступном пути проверяем только состояние процесса, не закрывая его.
            if (-not $process.HasExited) { return $true }
        } finally {
            $process.Dispose()
        }
    }
    return $false
}

function Copy-UpdateFile($from, $to) {
    # Полная копия появляется по окончательному имени только после завершения записи.
    $temp = "$to.copy." + [Guid]::NewGuid().ToString('N')
    try {
        [IO.File]::Copy($from, $temp)
        [IO.File]::Move($temp, $to)
    } finally {
        if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) }
    }
}

function Restore-Tmr($rollback) {
    if (Test-TargetRunning) { throw 'TMR.exe is still in use; rollback files retained' }
    if (-not [IO.File]::Exists($target)) {
        Copy-UpdateFile $rollback $target
    } else {
        $restore = "$rollback.restore"
        Copy-UpdateFile $rollback $restore
        try {
            if (Test-TargetRunning) { throw 'TMR.exe started during rollback; rollback files retained' }
            [IO.File]::Replace($restore, $target, [NullString]::Value)
        } finally {
            if ([IO.File]::Exists($restore)) { [IO.File]::Delete($restore) }
        }
    }
}

function Start-Tmr($key) {
    try {
        if ($key) { $env:TMR_UPDATE_STARTUP_KEY = $key }
        return Start-Process -FilePath $target -ArgumentList $launchArguments -WorkingDirectory $workDir -WindowStyle Hidden -PassThru
    } finally {
        Remove-Item Env:TMR_UPDATE_STARTUP_KEY -ErrorAction SilentlyContinue
    }
}

function Read-UpdateInfo($port, $challenge) {
    Add-Type -AssemblyName System.Net.Http
    $handler = [Net.Http.HttpClientHandler]::new()
    $handler.UseProxy = $false
    $handler.AllowAutoRedirect = $false
    $client = [Net.Http.HttpClient]::new($handler)
    try {
        $client.Timeout = [TimeSpan]::FromMilliseconds(1500)
        $client.MaxResponseContentBufferSize = 65536
        $client.DefaultRequestHeaders.Add('X-TMR-Update-Challenge', $challenge)
        $client.DefaultRequestHeaders.Add('X-TMR-Update-Version', $expectedVersion)
        $response = $client.GetAsync("http://127.0.0.1:$port/api/info").GetAwaiter().GetResult()
        try {
            if ([int]$response.StatusCode -ne 200) { return }
            $body = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
            return ConvertFrom-Json -InputObject $body
        } finally { $response.Dispose() }
    } finally { $client.Dispose() }
}

function Test-UpdateReady($port) {
    if ($port -lt 1 -or $port -gt 65535) { return $false }
    $challenge = [Guid]::NewGuid().ToString('N')
    try {
        $info = Read-UpdateInfo $port $challenge
        if ($info.version -isnot [string] -or $info.version -cne $expectedVersion -or $info.port -ne $port -or
                $info.updateStartupProof -isnot [string]) {
            return $false
        }
        $ascii = [Text.Encoding]::ASCII
        $hmac = [Security.Cryptography.HMACSHA256]::new($ascii.GetBytes($startupKey))
        try { $proof = [BitConverter]::ToString($hmac.ComputeHash($ascii.GetBytes($challenge))).Replace('-', '').ToLowerInvariant() }
        finally { $hmac.Dispose() }
        return $info.updateStartupProof -ceq $proof
    } catch {
        return $false
    }
}

function Invoke-Update($readyTimeout = 20, $imageExitTimeout = 12) {
    try {
        $guard = [IO.File]::Open("$target.update.lock", 'OpenOrCreate', 'ReadWrite', 'None')
    } catch {
        Write-UpdateLog 'Update aborted: the helper could not lock TMR.exe for updating'
        return
    }
    try {
        $old = Get-Process -Id $oldPid -ErrorAction SilentlyContinue
        if ($old -and -not $old.WaitForExit(30000)) {
            Write-UpdateLog 'Update aborted: the previous process did not exit'
            return
        }
        # При onefile старый процесс Python может выйти раньше загрузчика PyInstaller.
        $wait = [Diagnostics.Stopwatch]::StartNew()
        while (Test-TargetRunning) {
            if ($wait.Elapsed.TotalSeconds -ge $imageExitTimeout) {
                Write-UpdateLog 'Update aborted: a process is still using TMR.exe'
                return
            }
            Start-Sleep -Milliseconds 400
        }

        $rollback = $backup
        if ([IO.File]::Exists($backup)) {
            $rollback = "$backup.pending." + [Guid]::NewGuid().ToString('N')
        }
        try {
            if (-not [IO.File]::Exists($staged)) { throw 'Staged update is missing' }
            Copy-UpdateFile $target $rollback
            if (Test-TargetRunning) { throw 'TMR.exe started while preparing the update' }
            [IO.File]::Replace($staged, $target, [NullString]::Value)
        } catch {
            Write-UpdateLog ('Update swap failed: ' + $_.Exception.Message)
            # ReplaceFile can fail after removing the destination. Preserve the copy.
            if (-not [IO.File]::Exists($target) -and [IO.File]::Exists($rollback)) {
                Restore-Tmr $rollback
            }
            if ([IO.File]::Exists($target) -and -not (Test-TargetRunning)) { $null = Start-Tmr }
            return
        }

        $proc = $null
        try { $proc = Start-Tmr $startupKey }
        catch { Write-UpdateLog ('Updated TMR.exe failed to start: ' + $_.Exception.Message) }
        $ready = $false
        if ($proc) {
            $wait.Restart()
            do {
                Start-Sleep -Milliseconds 500
                if ($proc.HasExited) { break }
                # Автовыбор порта может отличаться от порта прошлого экземпляра.
                $port = $oldPort
                try {
                    $instance = Get-Content -Raw -LiteralPath (Join-Path $dataDir '.instance.json') | ConvertFrom-Json
                    $port = [int]$instance.port
                } catch {}
                $ready = (Test-UpdateReady $port) -and (-not $proc.HasExited)
            } until ($ready -or $wait.Elapsed.TotalSeconds -ge $readyTimeout)
        }

        if ($ready -and -not $proc.HasExited) {
            $name = [Regex]::Escape([IO.Path]::GetFileName($backup))
            Get-ChildItem -LiteralPath $workDir -File | Where-Object {
                $_.Name -eq [IO.Path]::GetFileName($backup) -or $_.Name -match "^$name\.pending\.[0-9a-f]{32}$"
            } | ForEach-Object {
                try { [IO.File]::Delete($_.FullName) }
                catch { Write-UpdateLog ('Could not remove rollback file: ' + $_.Exception.Message) }
            }
            Write-UpdateLog "Updated TMR.exe v$expectedVersion is ready"
        } elseif (-not $proc -or $proc.HasExited) {
            Restore-Tmr $rollback
            Write-UpdateLog 'Rolled back to previous TMR.exe after startup failure; rollback files retained'
            $null = Start-Tmr
        } else {
            Write-UpdateLog "TMR.exe v$expectedVersion readiness timed out; rollback files retained"
        }
    } catch {
        Write-UpdateLog ('Update incomplete; rollback files retained: ' + $_.Exception.Message)
    } finally {
        $guard.Dispose()
    }
}

Invoke-Update
""".strip()


def _spawn_windows_swap_helper(target_exe, staged_path, restart_args, target_version):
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
    env['TMR_UPD_ARGS'] = subprocess.list2cmdline(restart_args)
    env['TMR_UPD_VERSION'] = target_version
    env['TMR_UPD_KEY'] = secrets.token_hex(32)
    env['TMR_UPD_DATA'] = os.path.abspath(state.DATA)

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
        # У двух запущенных копий нет общего UPDATE_LOCK. Помощник получает свой
        # проверенный файл даже при параллельном скачивании в ту же папку.
        staged_path = target_exe + '.new.' + secrets.token_hex(16)
        staged = stage_verified_update(target_exe, expected_version=expected_version, staged_path=staged_path)
        target_version = staged['info']['latestVersion']
        restart_args = _build_restart_args(state.LAUNCH_ARGS)
        try:
            _spawn_windows_swap_helper(target_exe, staged['stagedPath'], restart_args, target_version)
        except OSError:
            try:
                os.remove(staged['stagedPath'])
            except OSError:
                pass
            raise

        hook = state.SHUTDOWN_HOOK
        if callable(hook):
            t = threading.Timer(0.45, hook)
            t.daemon = True
            t.start()
        restarting = True
        return {
            'ok': True,
            'restarting': True,
            'targetVersion': target_version,
            'backupCreated': staged['backupName'],
        }
    finally:
        if not restarting:
            state.UPDATE_LOCK.release()
