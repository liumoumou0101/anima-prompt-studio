#@title 2.5 [可选] 挂载 MJ Base+SFT 融合模型与 MOSSMergePreset 插件（从 Drive 拉取）
ENABLE_MJ_MERGE = True #@param {type:"boolean"}
AUTO_RELOAD_COMFY_IF_MISSING = True #@param {type:"boolean"}
"""位于「准备环境（第 2 格）」与「启动 ComfyUI（第 3 格）」之间：
1. 从 Drive 复制 moss_image_base_int8_convrot.safetensors 到 Colab 本地模型目录（已存在则跳过）；
2. 从 Drive 解压 ComfyUI-MOSS-Merge-Presets 插件到当前 ComfyUI 的 custom_nodes/；
3. 若 ComfyUI 正在运行但尚未加载 MOSSMergePreset 节点，自动安全停止旧进程，供紧随其后的第 3/4 格重新加载。
"""
import json
import os
import shutil
import urllib.request
import zipfile
from pathlib import Path

if not ENABLE_MJ_MERGE:
    print('未启用 MJ Base+SFT 融合挂载，已跳过。')
else:
    DRIVE_ROOT = Path('/content/drive/MyDrive/ComfyUI_Colab')
    LOCAL_MODELS = Path('/content/moss_models')

    if not DRIVE_ROOT.is_dir():
        raise RuntimeError('未找到 /content/drive/MyDrive/ComfyUI_Colab，请先挂载 Google Drive。')

    # 1. 复制 moss_image_base_int8_convrot.safetensors 到本地 SSD
    base_src = DRIVE_ROOT / 'models' / 'diffusion_models' / 'moss_image_base_int8_convrot.safetensors'
    base_dst = LOCAL_MODELS / 'diffusion_models' / 'moss_image_base_int8_convrot.safetensors'
    if not base_src.is_file():
        raise RuntimeError(f'Drive 中未找到 Base 模型：{base_src}，请先用 MJ_Models_To_Drive.ipynb 下载。')

    base_dst.parent.mkdir(parents=True, exist_ok=True)
    if base_dst.is_file() and base_dst.stat().st_size == base_src.stat().st_size:
        print(f'[跳过] 本地已存在完整 Base 模型：{base_dst}')
    else:
        print(f'正在从 Drive 复制 Base 模型（{base_src.stat().st_size / (1024**3):.2f} GB）到本地 SSD...', flush=True)
        part = base_dst.with_name(base_dst.name + '.part')
        with base_src.open('rb') as fin, part.open('wb') as fout:
            shutil.copyfileobj(fin, fout, length=8 * 1024 * 1024)
            fout.flush()
            os.fsync(fout.fileno())
        os.replace(part, base_dst)
        print(f'[完成] Base 模型已就绪：{base_dst}', flush=True)

    # 2. 定位当前 ComfyUI 目录并安装 ComfyUI-MOSS-Merge-Presets 插件
    candidates = [
        p for p in sorted(Path('/content').glob('ComfyUI*'))
        if p.is_dir() and (p / 'main.py').is_file()
    ]
    if not candidates:
        raise RuntimeError('未在 /content 下找到已解压的 ComfyUI 目录，请先运行第 2 格准备环境。')

    comfy_dir = candidates[0]
    plugin_dst = comfy_dir / 'custom_nodes' / 'ComfyUI-MOSS-Merge-Presets'
    plugin_zip = DRIVE_ROOT / 'custom_nodes' / 'ComfyUI-MOSS-Merge-Presets.zip'
    plugin_dir_src = DRIVE_ROOT / 'custom_nodes' / 'ComfyUI-MOSS-Merge-Presets'

    plugin_dst.parent.mkdir(parents=True, exist_ok=True)
    if (plugin_dst / '__init__.py').is_file():
        print(f'[跳过] 插件已存在于：{plugin_dst}')
    elif plugin_zip.is_file() and zipfile.is_zipfile(plugin_zip):
        tmp = Path('/content/_tmp_moss_merge_plugin')
        if tmp.exists():
            shutil.rmtree(tmp)
        with zipfile.ZipFile(plugin_zip) as zf:
            zf.extractall(tmp)
        roots = [p for p in tmp.iterdir() if p.is_dir()]
        if not roots:
            raise RuntimeError('插件压缩包内容异常。')
        if plugin_dst.exists():
            shutil.rmtree(plugin_dst)
        shutil.copytree(roots[0], plugin_dst)
        shutil.rmtree(tmp, ignore_errors=True)
        print(f'[完成] 已从压缩包挂载插件：{plugin_dst}', flush=True)
    elif plugin_dir_src.is_dir():
        if plugin_dst.exists():
            shutil.rmtree(plugin_dst)
        shutil.copytree(plugin_dir_src, plugin_dst)
        print(f'[完成] 已从目录挂载插件：{plugin_dst}', flush=True)
    else:
        raise RuntimeError(f'Drive 中未找到 ComfyUI-MOSS-Merge-Presets 插件：{plugin_zip}')

    if not (plugin_dst / '__init__.py').is_file():
        raise RuntimeError(f'插件挂载异常，缺少 __init__.py：{plugin_dst}')

    # 3. 检查运行中的 ComfyUI 是否已加载 MOSSMergePreset 节点
    def _merge_node_loaded():
        try:
            with urllib.request.urlopen('http://127.0.0.1:8188/object_info/MOSSMergePreset', timeout=3) as resp:
                data = json.load(resp)
            return 'MOSSMergePreset' in data
        except Exception:
            return None

    loaded = _merge_node_loaded()
    if loaded is True:
        print('[就绪] 运行中的 ComfyUI 已加载 MOSSMergePreset 节点，无需重启。')
    elif loaded is False and AUTO_RELOAD_COMFY_IF_MISSING:
        print('检测到运行中的 ComfyUI 尚未加载 MOSSMergePreset，正在安全停止旧进程以便重新加载...', flush=True)
        for var_name in ('MOSS_GATEWAY_PROCESS', 'MOSS_PROCESS'):
            proc = globals().get(var_name)
            if proc is not None and proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=10)
                except Exception:
                    proc.kill()
        print('[完成] 旧进程已停止，请运行下一格（启动 ComfyUI）和云端 API 入口单元格以加载新节点。', flush=True)
    else:
        print('[就绪] MJ 融合模型与插件已准备完毕，继续运行「启动 ComfyUI」单元格即可加载。')
