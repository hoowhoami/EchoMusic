//! ALSA PCM 标识的纯字符串逻辑。
//!
//! 不依赖 cpal / alsa，与平台解耦，以便在非 Linux 主机上钉住硬件设备的识别、
//! 规范化与匹配；枚举、打开等平台胶水见 `platform_linux.rs`。

/// 直通声卡的 PCM 前缀。`plughw` 只是在 `hw` 前加了格式/采样率转换，同样绕过音频服务。
const HARDWARE_PCM_PREFIXES: [&str; 2] = ["hw", "plughw"];

struct HardwarePcm {
    prefix: String,
    card: String,
    device: u32,
}

/// 是否为直通声卡的 ALSA PCM（`hw:*` / `plughw:*`）。
///
/// 只接受 PCM 标识：cpal 0.18 起 `description().name()` 是 `sof-hda-dsp, ALC295 Analog`
/// 这类友好描述，拿它来判断一个硬件设备都认不出来。
pub(crate) fn is_hardware_pcm(pcm_id: &str) -> bool {
    parse_hardware_pcm(pcm_id).is_some()
}

/// 统一成 cpal 枚举出的 `hw:CARD=0,DEV=0` 形态，让设置里存的旧写法（如 `hw:0,0`）
/// 能与当前枚举结果对上；不是硬件 PCM 时返回 `None`。
pub(crate) fn canonical_hardware_pcm_id(pcm_id: &str) -> Option<String> {
    let pcm = parse_hardware_pcm(pcm_id)?;
    Some(format!(
        "{}:CARD={},DEV={}",
        pcm.prefix, pcm.card, pcm.device
    ))
}

/// 两个标识是否指向同一个硬件 PCM。
///
/// 只统一写法（`hw:0,0` 与 `hw:CARD=0,DEV=0` 相同）。声卡下标与声卡 id
/// （`hw:CARD=PCH,DEV=0`）之间没有对照关系，按不同设备处理。
pub(crate) fn is_same_hardware_pcm(left: &str, right: &str) -> bool {
    match (
        canonical_hardware_pcm_id(left),
        canonical_hardware_pcm_id(right),
    ) {
        (Some(left), Some(right)) => left == right,
        _ => left.trim() == right.trim(),
    }
}

/// 硬件设备在设置页的展示名。
///
/// 同一块声卡的 `hw:` 与 `plughw:` 友好描述完全相同，而前端按展示名去重，
/// 所以展示名必须带上 PCM 标识才能把两者区分开。
pub(crate) fn hardware_display_name(pcm_id: &str, friendly_name: Option<&str>) -> String {
    let base = format!("ALSA Hardware ({pcm_id})");
    let friendly_name = friendly_name.map(str::trim).unwrap_or_default();
    // 没有描述时 cpal 会把名称回落成 PCM 标识，不必重复一遍
    if friendly_name.is_empty() || friendly_name == pcm_id {
        return base;
    }
    format!("{base} — {friendly_name}")
}

/// 解析出 `(前缀, 声卡, 设备)`。除 cpal 枚举出的 `hw:CARD=0,DEV=0` 外，还兼容
/// `hw:0,0`、`hw:0` 与省略设备下标的 `hw:CARD=0`（按 ALSA 语义即设备 0）。
fn parse_hardware_pcm(pcm_id: &str) -> Option<HardwarePcm> {
    let (prefix, params) = pcm_id.trim().split_once(':')?;
    let prefix = prefix.to_ascii_lowercase();
    if !HARDWARE_PCM_PREFIXES.contains(&prefix.as_str()) {
        return None;
    }

    let mut card = None;
    let mut device = None;
    // 不带 `KEY=` 的裸参数依次是声卡、设备、子设备
    let mut positional = 0usize;
    for param in params.split(',') {
        let param = param.trim();
        if param.is_empty() {
            return None;
        }
        let (key, value) = match param.split_once('=') {
            Some((key, value)) => (key.trim(), value.trim()),
            None => {
                let key = match positional {
                    0 => "CARD",
                    1 => "DEV",
                    _ => "SUBDEV",
                };
                positional += 1;
                (key, param)
            }
        };
        // 声卡可以写成下标或 id，设备号只能是整数
        match key.to_ascii_uppercase().as_str() {
            "CARD" if !value.is_empty() => card = Some(value.to_string()),
            "DEV" => device = Some(value.parse::<u32>().ok()?),
            // 子设备只用于多子设备声卡，独占打开时留给 ALSA 自行选择
            "SUBDEV" if !value.is_empty() => {}
            _ => return None,
        }
    }
    Some(HardwarePcm {
        prefix,
        card: card?,
        device: device.unwrap_or(0),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// cpal 0.18.1 的 ALSA 主机：PCM 标识在 `id()` 里，`description().name()` 是友好描述。
    /// `hw:` 与 `plughw:` 来自同一块声卡，友好描述完全相同。
    const ANALOG_PCM: &str = "hw:CARD=0,DEV=0";
    const ANALOG_PLUG_PCM: &str = "plughw:CARD=0,DEV=0";
    const ANALOG_FRIENDLY_NAME: &str = "sof-hda-dsp, ALC295 Analog";

    #[test]
    fn hardware_pcm_is_recognized_by_pcm_id_not_friendly_description() {
        for pcm_id in [
            ANALOG_PCM,
            ANALOG_PLUG_PCM,
            "hw:0,0",
            "HW:0,0",
            " plughw:1 ",
            "hw:CARD=0",
        ] {
            assert!(is_hardware_pcm(pcm_id), "{pcm_id} 应识别为硬件 PCM");
        }
        // 回归：2.3.2 在 Linux 上拿 description 的名称做这项判断，硬件设备全部漏判，
        // 设备列表里没有 ALSA 硬件项，「自动选择」也解析不到独占设备。
        for not_pcm in [
            ANALOG_FRIENDLY_NAME,
            "sysdefault:CARD=sofhdadsp",
            "hdmi:CARD=sofhdadsp,DEV=3",
            "pipewire",
            "default",
            // 裸 `hw` 取的是 ALSA 配置的默认声卡，无法确定具体设备
            "hw",
            "hw:",
            "",
        ] {
            assert!(!is_hardware_pcm(not_pcm), "{not_pcm} 不应识别为硬件 PCM");
        }
    }

    #[test]
    fn canonical_form_unifies_legacy_numeric_notation() {
        for legacy in ["hw:0,0", "hw:0", "hw:0,0,0", "hw:CARD=0", "HW:CARD=0,DEV=0"] {
            assert_eq!(
                canonical_hardware_pcm_id(legacy).as_deref(),
                Some(ANALOG_PCM),
                "{legacy} 应规范化为 {ANALOG_PCM}"
            );
        }
        assert_eq!(
            canonical_hardware_pcm_id("plughw:1,0").as_deref(),
            Some("plughw:CARD=1,DEV=0")
        );
        // 声卡 id 写法保留原样：它本身就能直接打开，只是无法与数字下标对照
        assert_eq!(
            canonical_hardware_pcm_id("hw:CARD=PCH,DEV=0").as_deref(),
            Some("hw:CARD=PCH,DEV=0")
        );
        assert_eq!(canonical_hardware_pcm_id(ANALOG_FRIENDLY_NAME), None);
        assert_eq!(canonical_hardware_pcm_id("hw:0,bad"), None);
    }

    #[test]
    fn same_hardware_pcm_compares_canonical_form() {
        assert!(is_same_hardware_pcm("hw:0,0", ANALOG_PCM));
        assert!(is_same_hardware_pcm(ANALOG_PCM, ANALOG_PCM));
        assert!(!is_same_hardware_pcm("hw:0,3", ANALOG_PCM));
        // hw 与 plughw 的协商能力不同，是两个设备
        assert!(!is_same_hardware_pcm(ANALOG_PCM, ANALOG_PLUG_PCM));
        assert!(!is_same_hardware_pcm("hw:CARD=PCH,DEV=0", ANALOG_PCM));
        assert!(is_same_hardware_pcm(" front ", "front"));
        assert!(!is_same_hardware_pcm("front", "surround40"));
    }

    #[test]
    fn hardware_display_name_keeps_pcm_id_to_tell_hw_and_plughw_apart() {
        let hw = hardware_display_name(ANALOG_PCM, Some(ANALOG_FRIENDLY_NAME));
        let plughw = hardware_display_name(ANALOG_PLUG_PCM, Some(ANALOG_FRIENDLY_NAME));
        assert_eq!(
            hw,
            "ALSA Hardware (hw:CARD=0,DEV=0) — sof-hda-dsp, ALC295 Analog"
        );
        assert_ne!(
            hw, plughw,
            "前端按展示名去重，hw 与 plughw 的展示名不能相同"
        );
    }

    #[test]
    fn hardware_display_name_falls_back_to_pcm_id() {
        assert_eq!(
            hardware_display_name(ANALOG_PCM, None),
            "ALSA Hardware (hw:CARD=0,DEV=0)"
        );
        assert_eq!(
            hardware_display_name(ANALOG_PCM, Some("  ")),
            "ALSA Hardware (hw:CARD=0,DEV=0)"
        );
        // 没有描述时 cpal 把名称回落成 PCM 标识
        assert_eq!(
            hardware_display_name(ANALOG_PCM, Some(ANALOG_PCM)),
            "ALSA Hardware (hw:CARD=0,DEV=0)"
        );
    }
}
