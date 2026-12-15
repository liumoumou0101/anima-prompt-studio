"""V3 runtime defaults. Legacy transport DTOs do not own generation policy."""
from dataclasses import dataclass


@dataclass(frozen=True)
class RuntimeProfile:
    id: str
    steps: int
    cfg: float
    sampler: str
    scheduler: str
    default_width: int = 896
    default_height: int = 1152

    @property
    def checkpoint_logical_name(self) -> str:
        return self.id

    @property
    def workflow_template_id(self) -> str:
        return "v3:" + self.id


class V3RuntimeProfiles:
    def __init__(self) -> None:
        self.profiles = {
            p.id: p for p in (
                RuntimeProfile("moss_image_sft_int8", 30, 3.0, "euler", "sgm_uniform", 1024, 1024),
                RuntimeProfile("krea2_turbo_int8", 8, 1.0, "euler", "simple", 1024, 1024),
                RuntimeProfile("krea2_raw_int8", 52, 3.5, "euler", "simple", 1024, 1024),
                RuntimeProfile("moody_krea2_mix_v3_uncensored_fp8", 8, 1.0, "euler", "simple", 1024, 1024),
                RuntimeProfile("anima_base_v1", 30, 4.0, "er_sde", "simple"),
                RuntimeProfile("anima_aesthetic_v1", 30, 4.0, "er_sde", "simple"),
                RuntimeProfile("anima_aesthetic_v1_0", 30, 4.0, "er_sde", "simple"),
                RuntimeProfile("anima_aesthetic_v1_1", 30, 4.0, "er_sde", "simple"),
                RuntimeProfile("anima_turbo_v1", 10, 1.0, "euler", "simple"),
                RuntimeProfile("anima_turbo_v1_1", 10, 1.0, "euler", "simple"),
                RuntimeProfile("anima_turbo_v1_2", 10, 1.0, "euler", "simple"),
                RuntimeProfile("anima_turbo_v1_2b", 10, 1.0, "euler", "simple"),
                RuntimeProfile("animayume_v1_0_final", 30, 5.5, "euler_ancestral", "normal"),
                RuntimeProfile("anima_2_9b_preview_v1", 30, 4.0, "euler", "sgm_uniform"),
                RuntimeProfile("miaomiao_harem_anima_2_9b_beta_1_1", 35, 4.5, "er_sde", "normal"),
                RuntimeProfile("animayume_v1_5_base", 30, 5.5, "euler_ancestral", "normal"),
                RuntimeProfile("miaomiao_harem_anima_v1_6", 30, 4.5, "euler", "normal"),
                RuntimeProfile("wai_anima_v1_0", 28, 4.0, "er_sde", "simple"),
            )
        }

    def get_model(self, model_id: str) -> RuntimeProfile:
        try:
            return self.profiles[model_id]
        except KeyError as exc:
            raise ValueError(f"未知 V3 模型：{model_id}") from exc

    def get_generation_preset(self, model_id: str, preset_id: str) -> RuntimeProfile:
        # Historical names are provenance only. Missing fields use V3 defaults.
        return self.get_model(model_id)
