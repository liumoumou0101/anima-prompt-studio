import hashlib
import json
import struct
from pathlib import Path

import pytest

from anima_prompt_studio_v3.runtime.lora_library import LoraLibrary, validate_library_resources
from anima_prompt_studio_v3.core.lora_resolution import ResourceUnavailable


def tensor_file(path, value=b'1234'):
    header = json.dumps({'lora_unet_test.lora_down.weight': {'dtype': 'F32', 'shape': [1], 'data_offsets': [0, 4]}}).encode()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(struct.pack('<Q', len(header)) + header + value)
    return hashlib.sha256(path.read_bytes()).hexdigest()


def test_scan_deduplicates_renames_and_preserves_classification(tmp_path):
    library = LoraLibrary(tmp_path / 'state.db', tmp_path / 'loras')
    digest = tensor_file(library.root / 'style.safetensors')
    tensor_file(library.root / 'nested' / 'same.safetensors')
    first = library.scan()
    assert len(first['items']) == 1
    library.update(digest, {'name': 'My style', 'family': 'anima', 'trigger_words': ['CF']})
    (library.root / 'style.safetensors').rename(library.root / 'renamed.safetensors')
    second = library.scan()['items'][0]
    assert second['id'] == digest and second['name'] == 'My style'
    assert second['trigger_words'] == ['CF']
    assert second['file_name'] == f'anima_library/{digest}.safetensors'
    assert second['present']


def test_changed_bytes_create_new_identity_and_missing_record_survives(tmp_path):
    library = LoraLibrary(tmp_path / 'state.db', tmp_path / 'loras')
    first = tensor_file(library.root / 'style.safetensors')
    library.scan()
    second = tensor_file(library.root / 'style.safetensors', b'abcd')
    items = {item['sha256']: item for item in library.scan()['items']}
    assert items[first]['present'] is False
    assert items[second]['present'] is True
    assert library.local_path(first) is None


def test_scan_rejects_incomplete_files_and_path_escape(tmp_path):
    library = LoraLibrary(tmp_path / 'state.db', tmp_path / 'loras')
    library.root.mkdir(parents=True)
    (library.root / 'partial.safetensors').write_bytes(struct.pack('<Q', 500) + b'{')
    result = library.scan()
    assert not result['items'] and result['errors']
    with pytest.raises(ValueError):
        library.get('../outside')


def test_library_selection_requires_confirmed_family_and_matching_bytes(tmp_path):
    db = tmp_path / 'state.db'
    library = LoraLibrary(db, tmp_path / 'loras')
    digest = tensor_file(library.root / 'style.safetensors')
    item = library.scan()['items'][0]
    resource = {'logical_id': 'library:' + digest, 'sha256': digest, 'file_name': item['file_name'], 'enabled': True}
    with pytest.raises(ResourceUnavailable):
        validate_library_resources(db, 'anima_turbo_v1_1', [resource])
    library.update(digest, {'family': 'anima'})
    validate_library_resources(db, 'anima_turbo_v1_1', [resource])
    with pytest.raises(ResourceUnavailable):
        validate_library_resources(db, 'moss_image_sft_int8', [resource])
    validate_library_resources(db, 'moss_image_sft_int8', [{**resource, 'enabled': False}])
    with pytest.raises(ResourceUnavailable):
        validate_library_resources(db, 'anima_turbo_v1_1', [{**resource, 'file_name': 'wrong.safetensors'}])


def test_local_path_rechecks_file_identity_after_scan(tmp_path):
    library = LoraLibrary(tmp_path / 'state.db', tmp_path / 'loras')
    digest = tensor_file(library.root / 'style.safetensors')
    library.scan()
    tensor_file(library.root / 'style.safetensors', b'abcd')
    with pytest.raises(ValueError):
        library.local_path(digest)


@pytest.mark.parametrize('dtype,shape', [('NONSENSE', [1]), ('F32', [1000])])
def test_scan_rejects_invalid_dtype_or_tensor_size(tmp_path, dtype, shape):
    library = LoraLibrary(tmp_path / 'state.db', tmp_path / 'loras')
    path = library.root / 'wrong.safetensors'
    path.parent.mkdir()
    header = json.dumps({'lora_unet_test.weight': {'dtype': dtype, 'shape': shape, 'data_offsets': [0, 4]}}).encode()
    path.write_bytes(struct.pack('<Q', len(header)) + header + b'1234')
    result = library.scan()
    assert not result['items'] and result['errors']


def test_metadata_normalizes_empty_and_duplicate_trigger_words(tmp_path):
    library = LoraLibrary(tmp_path / 'state.db', tmp_path / 'loras')
    sha = tensor_file(library.root / 'style.safetensors')
    library.scan()
    item = library.update(sha, {'trigger_words': [' CF ', '', 'CF'], 'model_profiles': [' ', 'anima_turbo_v1_1']})
    assert item['trigger_words'] == ['CF']
    assert item['model_profiles'] == ['anima_turbo_v1_1']


def test_category_inference_rich_metadata_and_extended_slider_weight_bounds(tmp_path):
    library = LoraLibrary(tmp_path / 'state.db', tmp_path / 'loras')
    slider_sha = tensor_file(library.root / 'anima' / '滑块与视角' / 'angle.safetensors', b'1111')
    r18_sha = tensor_file(library.root / 'anima' / '姿势与R18' / 'pose.safetensors', b'2222')
    scanned = {item['sha256']: item for item in library.scan()['items']}
    assert scanned[slider_sha]['family'] == 'anima'
    assert scanned[slider_sha]['category'] == 'slider'
    assert scanned[r18_sha]['category'] == 'pose_r18'

    updated = library.update(slider_sha, {
        'name': '仰俯角滑块',
        'category': 'slider',
        'summary': '双向俯仰角控制',
        'weight_hint': '-1.5 ~ +1.5（负=仰拍，正=俯拍）',
        'notes': '建议配合 POV 滑块使用',
        'tags': ['仰拍', ' 俯拍 ', '仰拍'],
        'favorite': True,
        'weight': 4.5,
    })
    assert updated['summary'] == '双向俯仰角控制'
    assert updated['weight_hint'] == '-1.5 ~ +1.5（负=仰拍，正=俯拍）'
    assert updated['tags'] == ['仰拍', '俯拍']
    assert updated['favorite'] is True
    assert updated['weight'] == 4.5

    listed = library.list()['items']
    assert listed[0]['sha256'] == slider_sha  # favorites sort first

    with pytest.raises(ValueError):
        library.update(slider_sha, {'weight': 7.0})
    with pytest.raises(ValueError):
        library.update(slider_sha, {'category': 'not_a_category'})


def test_subcategory_conflict_group_cover_and_batch_update(tmp_path):
    import io
    from PIL import Image

    library = LoraLibrary(tmp_path / 'state.db', tmp_path / 'loras')
    s1 = tensor_file(library.root / 'anima' / 'style1.safetensors', b'aaaa')
    s2 = tensor_file(library.root / 'anima' / 'style2.safetensors', b'bbbb')
    library.scan()

    batch = library.batch_update(
        [s1, s2],
        {'category': 'style', 'subcategory': '画师风格', 'conflict_group': 'style_exclusive', 'favorite': True},
    )
    assert batch['updated'] == 2
    assert len(batch['items']) == 2
    assert all(item['category'] == 'style' for item in batch['items'])
    assert all(item['subcategory'] == '画师风格' for item in batch['items'])
    assert all(item['conflict_group'] == 'style_exclusive' for item in batch['items'])
    assert all(item['favorite'] is True for item in batch['items'])

    # Gallery cover reference
    with_gallery = library.update(s1, {'cover_image': 'gallery:proj/img_01.png'})
    assert with_gallery['cover_image'] == 'gallery:proj/img_01.png'
    assert with_gallery['cover_thumbnail_url'].startswith('/api/v3/gallery/assets/thumbnail?path=')

    # Uploaded custom cover (converted to WebP)
    buf = io.BytesIO()
    Image.new('RGB', (32, 32), (120, 180, 90)).save(buf, format='PNG')
    with_upload = library.save_cover_bytes(s2, buf.getvalue())
    assert with_upload['cover_image'].startswith(f'upload:{s2}_')
    assert with_upload['cover_image'].endswith('.webp')
    assert with_upload['cover_thumbnail_url'].startswith(f'/api/v3/loras/{s2}/cover')
    cover_file = library.cover_file_path(s2)
    assert cover_file is not None and cover_file.is_file()

    # Clearing cover removes reference
    cleared = library.update(s2, {'cover_image': ''})
    assert cleared['cover_image'] == ''
    assert cleared['cover_thumbnail_url'] == ''
    assert library.cover_file_path(s2) is None

    # Turbo compatibility and recommended_models
    compat = library.update(s1, {'turbo_compat': 'avoid', 'recommended_models': 'Anima Aesthetic / Base（不适合 Turbo）'})
    assert compat['turbo_compat'] == 'avoid'
    assert 'Aesthetic' in compat['recommended_models']


def test_workflow_compiler_auto_injects_enabled_lora_triggers_with_dedup():
    from anima_prompt_studio.domain.models import LoRASelection
    from anima_prompt_studio_v3.core.workflow_compiler import V3WorkflowCompiler

    loras = [
        LoRASelection(logical_id='a', file_name='a.safetensors', weight=0.9, enabled=True, trigger_words=['@k4nz4r1n', 'masterpiece']),
        LoRASelection(logical_id='b', file_name='b.safetensors', weight=0.8, enabled=True, trigger_words=['@K4NZ4R1N', '@anifr']),
        LoRASelection(logical_id='c', file_name='c.safetensors', weight=0.8, enabled=False, trigger_words=['@disabled_trigger']),
    ]
    active = [item for item in loras if item.enabled]
    text, injected = V3WorkflowCompiler._inject_lora_triggers('masterpiece, 1girl, white hair', active)
    assert injected == ['@k4nz4r1n', '@anifr']
    assert text == '@k4nz4r1n, @anifr, masterpiece, 1girl, white hair'
