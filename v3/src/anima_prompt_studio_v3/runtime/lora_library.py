"""Local, content-addressed LoRA assets supplied by the user."""
from __future__ import annotations

import hashlib
from contextlib import contextmanager
import io
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import struct
import sys
from threading import Lock, RLock
from urllib.parse import quote

from ..core.lora_resolution import ResourceUnavailable

KEY = 'lora_library_v1'
SHA = re.compile(r'^[a-f0-9]{64}$')
MAX_BYTES = 4 * 1024 ** 3
DTYPE_BYTES = {'BOOL': 1, 'I8': 1, 'U8': 1, 'I16': 2, 'U16': 2, 'I32': 4, 'U32': 4,
               'I64': 8, 'U64': 8, 'F16': 2, 'BF16': 2, 'F32': 4, 'F64': 8,
               'F8_E4M3': 1, 'F8_E5M2': 1, 'F8_E8M0': 1}
_LOCK = RLock()
CATEGORIES = {'style', 'detail', 'slider', 'effect', 'background', 'pose_r18', 'character', 'other'}
TURBO_COMPAT_VALUES = {'', 'good', 'caution', 'avoid'}
MIN_WEIGHT = -6.0
MAX_WEIGHT = 6.0
MAX_COVER_BYTES = 15 * 1024 * 1024
EDITABLE = {
    'name', 'family', 'category', 'subcategory', 'conflict_group', 'cover_image',
    'turbo_compat', 'recommended_models',
    'summary', 'weight_hint', 'notes', 'tags', 'favorite',
    'model_profiles', 'trigger_words', 'weight', 'clip_weight',
}
BATCH_EDITABLE = {'family', 'category', 'subcategory', 'conflict_group', 'turbo_compat', 'recommended_models', 'favorite'}


def default_lora_root():
    if os.environ.get('ANIMA_LORA_DIR'):
        return Path(os.environ['ANIMA_LORA_DIR']).absolute()
    base = Path(sys.executable).parent if getattr(sys, 'frozen', False) else Path(__file__).resolve().parents[4]
    return base / 'loras'


def remote_file_name(sha256):
    if not SHA.fullmatch(sha256):
        raise ValueError('LoRA 文件标识无效。')
    return f'anima_library/{sha256}.safetensors'


def _infer_family_from_path(relative_path: str) -> str:
    parts = [part.casefold() for part in Path(relative_path).parts[:-1]]
    if not parts:
        return 'unknown'
    top = parts[0]
    if top == 'anima' or 'anima' in top:
        return 'anima'
    if top == 'moss' or 'moss' in top:
        return 'moss'
    if top == 'krea' or 'krea' in top:
        return 'krea'
    if top in {'sdxl', 'illustrious'} or 'sdxl' in top or 'illustrious' in top:
        return 'sdxl'
    return 'unknown'


def _infer_category_from_path(relative_path: str) -> str:
    parts = [part.casefold() for part in Path(relative_path).parts[:-1]]
    for part in parts:
        if any(token in part for token in ('r18', 'nsfw', 'pose', '姿势')):
            return 'pose_r18'
        if any(token in part for token in ('style', '画风')):
            return 'style'
        if any(token in part for token in ('detail', 'repair', '细节', '修复')):
            return 'detail'
        if any(token in part for token in ('slider', 'camera', 'angle', '滑块', '视角', '构图')):
            return 'slider'
        if any(token in part for token in ('effect', 'light', 'concept', '特效', '光影', '概念')):
            return 'effect'
        if any(token in part for token in ('background', 'scene', 'scenery', '背景', '场景')):
            return 'background'
        if any(token in part for token in ('character', 'char', '角色')):
            return 'character'
    return 'other'


def _cover_thumbnail_url(sha256: str, cover_image: str) -> str:
    cover = (cover_image or '').strip()
    if not cover:
        return ''
    if cover.startswith('upload:'):
        token = cover[7:].strip()
        if not token or '/' in token or '\\' in token or '..' in token:
            return ''
        return f'/api/v3/loras/{sha256}/cover?v={quote(token, safe="")}'
    gallery_path = cover[8:].strip() if cover.startswith('gallery:') else cover
    if not gallery_path:
        return ''
    return f'/api/v3/gallery/assets/thumbnail?path={quote(gallery_path, safe="/")}&size=640'


def _normalize_record(record: dict) -> dict:
    item = dict(record)
    category = item.get('category')
    item['category'] = category if category in CATEGORIES else 'other'
    item['subcategory'] = str(item.get('subcategory') or '')
    item['conflict_group'] = str(item.get('conflict_group') or '')
    item['cover_image'] = str(item.get('cover_image') or '')
    item['cover_thumbnail_url'] = _cover_thumbnail_url(str(item.get('sha256') or ''), item['cover_image'])
    tc = str(item.get('turbo_compat') or '').strip().lower()
    item['turbo_compat'] = tc if tc in TURBO_COMPAT_VALUES else ''
    item['recommended_models'] = str(item.get('recommended_models') or '')
    item['summary'] = str(item.get('summary') or '')
    item['weight_hint'] = str(item.get('weight_hint') or '')
    item['notes'] = str(item.get('notes') or '')
    raw_tags = item.get('tags')
    item['tags'] = [str(v) for v in raw_tags] if isinstance(raw_tags, list) else []
    item['favorite'] = bool(item.get('favorite', False))
    return item


def file_digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def validate_tensor_file(path):
    """Read only the bounded safetensors header and check payload offsets."""
    size = path.stat().st_size
    if size < 10 or size > MAX_BYTES:
        raise ValueError('文件大小无效，最大支持 4 GiB。')
    with path.open('rb') as stream:
        length = struct.unpack('<Q', stream.read(8))[0]
        if not 2 <= length <= min(16 * 1024 ** 2, size - 8):
            raise ValueError('文件头不完整，请等文件复制完成后刷新。')
        header = json.loads(stream.read(length))
    if not isinstance(header, dict):
        raise ValueError('不是有效的 safetensors 文件。')
    intervals = []
    lora_keys = False
    for key, tensor in header.items():
        if key == '__metadata__':
            continue
        if not isinstance(tensor, dict) or not isinstance(tensor.get('dtype'), str):
            raise ValueError('模型张量信息无效。')
        shape, offsets = tensor.get('shape'), tensor.get('data_offsets')
        if (not isinstance(shape, list) or any(type(n) is not int or n < 0 for n in shape)
                or not isinstance(offsets, list) or len(offsets) != 2
                or any(type(n) is not int for n in offsets)
                or not 0 <= offsets[0] <= offsets[1] <= size - 8 - length):
            raise ValueError('模型数据不完整或偏移无效。')
        width = DTYPE_BYTES.get(tensor['dtype'])
        if width is None:
            raise ValueError('LoRA 使用了暂不支持的数据类型。')
        if offsets[1] - offsets[0] != math.prod(shape) * width:
            raise ValueError('LoRA 张量形状与实际数据长度不符。')
        intervals.append(tuple(offsets))
        lowered = key.lower()
        lora_keys = lora_keys or any(
            word in lowered
            for word in ('lora_', '.lora', 'lora.', 'lokr_', 'hada_', 'loha_', 'oft_', 'boft_', 'diff_b')
        )
    end = 0
    for start, stop in sorted(intervals):
        if start != end:
            raise ValueError('模型数据存在缺口或重复区间。')
        end = stop
    if not intervals or end != size - 8 - length or not lora_keys:
        raise ValueError('文件不完整，或没有识别到 LoRA 权重。')


class LoraLibrary:
    def __init__(self, database, root=None):
        self.database = Path(database)
        self.root = Path(root) if root is not None else default_lora_root()
        self._scan_lock = Lock()

    @contextmanager
    def _connection(self):
        self.database.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(self.database, timeout=15)
        try:
            conn.execute('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value_json TEXT NOT NULL)')
            yield conn
        finally:
            conn.close()

    @staticmethod
    def _read(conn):
        row = conn.execute('SELECT value_json FROM settings WHERE key=?', (KEY,)).fetchone()
        return json.loads(row[0]) if row else {}

    def _records(self):
        with self._connection() as conn:
            return self._read(conn)

    def _save(self, mutate):
        with _LOCK, self._connection() as conn:
            conn.execute('BEGIN IMMEDIATE')
            records = self._read(conn)
            result = mutate(records)
            conn.execute('INSERT INTO settings(key,value_json) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json',
                         (KEY, json.dumps(records, ensure_ascii=False)))
            conn.commit()
            return result

    def _safe_path(self, relative):
        path = self.root / relative
        if not path.resolve().is_relative_to(self.root.resolve()):
            raise ValueError('文件路径超出 LoRA 目录。')
        for part in (path, *path.parents):
            if part.is_symlink() or part.is_junction():
                raise ValueError('LoRA 目录内不支持链接或目录联接。')
            if part == self.root:
                break
        return path

    def list(self):
        items = [_normalize_record(item) for item in self._records().values()]
        return {
            'root_path': str(self.root),
            'items': sorted(items, key=lambda i: (not i['favorite'], i['name'].casefold(), i['sha256'])),
            'errors': [],
        }

    def get(self, sha256):
        remote_file_name(sha256)
        item = self._records().get(sha256)
        if item is None:
            raise KeyError(sha256)
        return _normalize_record(item)

    def scan(self):
        with self._scan_lock:
            return self._scan()

    def _scan(self):
        self.root.mkdir(parents=True, exist_ok=True)
        existing = self._records()
        cached_digests: dict[tuple[str, int, int], str] = {}
        for sha, rec in existing.items():
            if (
                rec.get('valid')
                and rec.get('relative_path')
                and isinstance(rec.get('size_bytes'), int)
                and isinstance(rec.get('mtime_ns'), int)
            ):
                cached_digests[(rec['relative_path'], rec['size_bytes'], rec['mtime_ns'])] = sha
        assets, errors = {}, []
        for path in sorted(self.root.rglob('*.safetensors')):
            try:
                relative_parts = path.relative_to(self.root).parts
                if any(part.startswith('_') for part in relative_parts[:-1]):
                    continue
                relative = path.relative_to(self.root).as_posix()
                self._safe_path(relative)
                before = path.stat()
                cached_sha = cached_digests.get((relative, before.st_size, before.st_mtime_ns))
                if cached_sha is not None:
                    sha = cached_sha
                else:
                    validate_tensor_file(path)
                    sha = file_digest(path)
                after = path.stat()
                if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
                    raise ValueError('文件仍在复制或被修改，请稍后刷新。')
                assets.setdefault(sha, {
                    'relative_path': relative,
                    'size_bytes': after.st_size,
                    'mtime_ns': after.st_mtime_ns,
                    'suggested_name': path.stem,
                    'inferred_family': _infer_family_from_path(relative),
                    'inferred_category': _infer_category_from_path(relative),
                })
            except (OSError, ValueError, TypeError, struct.error) as exc:
                errors.append({'path': str(path.relative_to(self.root)), 'error': str(exc)[:400]})

        def merge(records):
            for record in records.values():
                record['present'] = False
            for sha, asset in assets.items():
                record = records.setdefault(sha, {
                    'id': sha,
                    'sha256': sha,
                    'name': asset['suggested_name'],
                    'family': asset['inferred_family'],
                    'category': asset['inferred_category'],
                    'subcategory': '',
                    'conflict_group': '',
                    'cover_image': '',
                    'turbo_compat': '',
                    'recommended_models': '',
                    'summary': '',
                    'weight_hint': '',
                    'notes': '',
                    'tags': [],
                    'favorite': False,
                    'model_profiles': [],
                    'trigger_words': [],
                    'weight': 1.0,
                    'clip_weight': None,
                })
                if (not record.get('category') or record.get('category') == 'other') and asset['inferred_category'] != 'other':
                    record['category'] = asset['inferred_category']
                record.setdefault('category', 'other')
                record.setdefault('subcategory', '')
                record.setdefault('conflict_group', '')
                record.setdefault('cover_image', '')
                record.setdefault('turbo_compat', '')
                record.setdefault('recommended_models', '')
                record.setdefault('summary', '')
                record.setdefault('weight_hint', '')
                record.setdefault('notes', '')
                record.setdefault('tags', [])
                record.setdefault('favorite', False)
                record.update({
                    k: v for k, v in asset.items()
                    if k not in {'suggested_name', 'inferred_family', 'inferred_category'}
                })
                record.update(file_name=remote_file_name(sha), present=True, valid=True, error='')
        self._save(merge)
        return {**self.list(), 'errors': errors}

    def update(self, sha256, payload):
        payload = dict(payload)
        remote_file_name(sha256)
        if set(payload) - EDITABLE:
            raise ValueError('只允许编辑 LoRA 资料。')
        if payload.get('family', 'unknown') not in {'anima', 'moss', 'krea', 'sdxl', 'unknown'}:
            raise ValueError('模型系列无效。')
        if 'category' in payload and payload['category'] not in CATEGORIES:
            raise ValueError('LoRA 分类无效。')
        if 'turbo_compat' in payload:
            tc_val = str(payload['turbo_compat']).strip().lower()
            if tc_val not in TURBO_COMPAT_VALUES:
                raise ValueError('Turbo 兼容性标识无效。')
            payload['turbo_compat'] = tc_val
        if 'favorite' in payload and type(payload['favorite']) is not bool:
            raise ValueError('收藏标记无效。')
        for field in ('weight', 'clip_weight'):
            value = payload.get(field)
            if value is not None and (type(value) not in (int, float) or not MIN_WEIGHT <= value <= MAX_WEIGHT):
                raise ValueError('LoRA 权重须在 -6 至 6 之间。')
        for field, max_len in (
            ('subcategory', 60),
            ('conflict_group', 60),
            ('recommended_models', 120),
            ('cover_image', 500),
            ('summary', 240),
            ('weight_hint', 200),
            ('notes', 2000),
        ):
            if field in payload:
                if not isinstance(payload[field], str) or len(payload[field].strip()) > max_len:
                    raise ValueError('LoRA 说明字段长度超出限制。')
                payload[field] = payload[field].strip()
        if 'cover_image' in payload and payload['cover_image']:
            cover = payload['cover_image']
            if '..' in cover or '\\' in cover:
                raise ValueError('封面路径无效。')
        for field, limit, item_max in (('trigger_words', 32, 200), ('tags', 32, 80), ('model_profiles', 100, 200)):
            if field in payload and (not isinstance(payload[field], list) or len(payload[field]) > limit
                    or any(not isinstance(v, str) or len(v) > item_max for v in payload[field])):
                raise ValueError('LoRA 资料格式无效。')
            if field in payload:
                payload[field] = list(dict.fromkeys(value.strip() for value in payload[field] if value.strip()))
        if 'name' in payload and (not isinstance(payload['name'], str) or not 1 <= len(payload['name'].strip()) <= 200):
            raise ValueError('名称须包含 1 至 200 个字符。')
        if 'name' in payload:
            payload['name'] = payload['name'].strip()
        def change(records):
            if sha256 not in records:
                raise KeyError(sha256)
            records[sha256].update(payload)
            return _normalize_record(records[sha256])
        return self._save(change)

    def batch_update(self, sha256s: list[str], payload: dict):
        if not sha256s or len(sha256s) > 300:
            raise ValueError('批量更新每次需选择 1 至 300 项 LoRA。')
        payload = dict(payload)
        if not payload or set(payload) - BATCH_EDITABLE:
            raise ValueError('批量更新仅支持修改系列、分类、子分组、互斥组或收藏状态。')
        if 'family' in payload and payload['family'] not in {'anima', 'moss', 'krea', 'sdxl', 'unknown'}:
            raise ValueError('模型系列无效。')
        if 'category' in payload and payload['category'] not in CATEGORIES:
            raise ValueError('LoRA 分类无效。')
        if 'turbo_compat' in payload:
            tc_val = str(payload['turbo_compat']).strip().lower()
            if tc_val not in TURBO_COMPAT_VALUES:
                raise ValueError('Turbo 兼容性标识无效。')
            payload['turbo_compat'] = tc_val
        if 'favorite' in payload and type(payload['favorite']) is not bool:
            raise ValueError('收藏标记无效。')
        for field, max_len in (('subcategory', 60), ('conflict_group', 60), ('recommended_models', 120)):
            if field in payload:
                if not isinstance(payload[field], str) or len(payload[field].strip()) > max_len:
                    raise ValueError('字段长度超出限制。')
                payload[field] = payload[field].strip()
        unique_shas = list(dict.fromkeys(sha256s))
        for sha in unique_shas:
            remote_file_name(sha)

        def mutate(records):
            updated = []
            for sha in unique_shas:
                if sha in records:
                    records[sha].update(payload)
                    updated.append(_normalize_record(records[sha]))
            return updated

        items = self._save(mutate)
        return {'updated': len(items), 'items': items}

    @property
    def covers_dir(self) -> Path:
        return self.database.parent / 'lora_covers'

    def save_cover_bytes(self, sha256: str, raw: bytes) -> dict:
        remote_file_name(sha256)
        self.get(sha256)
        if not raw or len(raw) > MAX_COVER_BYTES:
            raise ValueError('封面图片大小须在 1 字节至 15 MiB 之间。')
        from PIL import Image, ImageOps
        try:
            with Image.open(io.BytesIO(raw)) as img:
                img = ImageOps.exif_transpose(img)
                if img.mode not in ('RGB', 'RGBA'):
                    img = img.convert('RGB')
                img.thumbnail((768, 768))
                buf = io.BytesIO()
                img.save(buf, format='WEBP', quality=84, method=4)
                encoded = buf.getvalue()
        except Exception as exc:
            raise ValueError('无法解析上传的封面图片，请上传有效的 PNG/JPG/WebP 图片。') from exc

        self.covers_dir.mkdir(parents=True, exist_ok=True)
        digest8 = hashlib.sha256(encoded).hexdigest()[:10]
        filename = f'{sha256}_{digest8}.webp'
        target = self.covers_dir / filename
        temp = self.covers_dir / f'.{filename}.part'
        temp.write_bytes(encoded)
        os.replace(temp, target)

        for old in self.covers_dir.glob(f'{sha256}_*.webp'):
            if old.name != filename:
                old.unlink(missing_ok=True)

        return self.update(sha256, {'cover_image': f'upload:{filename}'})

    def cover_file_path(self, sha256: str) -> Path | None:
        item = self.get(sha256)
        cover = item.get('cover_image') or ''
        if not cover.startswith('upload:'):
            return None
        filename = cover[7:].strip()
        if not filename or '/' in filename or '\\' in filename or '..' in filename:
            return None
        path = (self.covers_dir / filename).resolve()
        if not path.is_relative_to(self.covers_dir.resolve()) or not path.is_file():
            return None
        return path

    def delete(self, sha256):
        remote_file_name(sha256)
        def remove(records):
            if sha256 not in records:
                raise KeyError(sha256)
            return dict(records.pop(sha256))
        return self._save(remove)

    def local_path(self, sha256, *, verify_digest: bool = True):
        record = self.get(sha256)
        if not record['present']:
            return None
        path = self._safe_path(record['relative_path'])
        if not path.is_file():
            return None
        if verify_digest and file_digest(path) != sha256:
            raise ValueError('本地 LoRA 文件已改变，请刷新资料库后重试。')
        return path


def validate_library_resources(database, model_profile, resources):
    """Validate newly requested library selections; frozen jobs use their saved graph."""
    library = LoraLibrary(database)
    family = ('moss' if model_profile.startswith('moss') else
              'krea' if 'krea' in model_profile.lower() else
              'anima' if 'anima' in model_profile.lower() else
              'sdxl' if any(word in model_profile.lower() for word in ('sdxl', 'illustrious')) else None)
    for resource in resources:
        value = resource if isinstance(resource, dict) else resource.model_dump()
        if not value.get('enabled', True) or not (value.get('sha256') or value['logical_id'].startswith('library:')):
            continue
        sha = value.get('sha256') or value['logical_id'].removeprefix('library:')
        try:
            record = library.get(sha)
        except (KeyError, ValueError) as exc:
            raise ResourceUnavailable('missing_lora', 'LoRA 尚未收录，请刷新本地资料库。') from exc
        if value['file_name'] != remote_file_name(sha) or value['logical_id'] != 'library:' + sha:
            raise ResourceUnavailable('lora_unmapped', 'LoRA 的内容标识与文件不一致。')
        if record['family'] == 'unknown':
            raise ResourceUnavailable('incompatible_model', '请先在 LoRA 库中确认这个文件的适用模型系列。')
        if record['family'] != family or (record['model_profiles'] and model_profile not in record['model_profiles']):
            raise ResourceUnavailable('incompatible_model', '所选 LoRA 的声明适用模型与当前底模不一致。')
        if model_profile in {'anima_2_9b_preview_v1', 'miaomiao_harem_anima_2_9b_beta_1_1'} and model_profile not in record['model_profiles']:
            raise ResourceUnavailable(
                'incompatible_model',
                'Anima 2.9B 为 40 层扩展结构，旧版 28 层 Anima LoRA 不兼容；仅当 LoRA 在资料库中明确勾选适用对应 Anima 2.9B 模型时才允许加载。',
            )
