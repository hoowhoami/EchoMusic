//! 小米音箱硬件型号能力目录。
//!
//! 型号清单属于事实性实测数据，参考：
//! - XiaoaiCast-Pro（MIT）DeviceCatalog / MiAir 实测白名单
//! - songloft-plugin-miot（Apache-2.0）constants.ts 补充的 X8S / K03 / QH2P 等型号
//!
//! 策略取 songloft 的稳妥口径：仅白名单默认走 `player_play_music`，
//! 其余型号默认走 `player_play_url`，并在 music 接口失败时自动降级。

/// 默认走 `player_play_music` 的硬件型号（大写比较）。
pub const MUSIC_API_MODELS: &[&str] = &[
    "X08C", "X08E", "X8S", "X8F", "X4B", "LX05", "LX05A", "OH11", "OH2", "OH2P", "X6A", "LX04",
    "L05B", "L05C", "LX06", "L06A", "X08A", "X10A", "L15A", "L07A", "L16A", "L16B", "L17A", "K03",
    "QH2P",
];

/// 走 music 接口前仍需先执行 pause → stop 预停的型号。
/// K03（小爱音箱儿童版）在播放中直接 REPLACE_ALL 会只停旧播放而不拉新流。
pub const MUSIC_API_PRE_STOP_MODELS: &[&str] = &["K03"];

pub fn normalize_hardware(value: &str) -> String {
    value.trim().to_ascii_uppercase()
}

pub fn should_use_music_api(hardware: &str, force_url_api: bool) -> bool {
    if force_url_api {
        return false;
    }
    let hw = normalize_hardware(hardware);
    !hw.is_empty() && MUSIC_API_MODELS.contains(&hw.as_str())
}

pub fn needs_pre_stop_before_music(hardware: &str) -> bool {
    let hw = normalize_hardware(hardware);
    !hw.is_empty() && MUSIC_API_PRE_STOP_MODELS.contains(&hw.as_str())
}

/// `player_play_url` 的 type：点亮「正在播放」灯/封面用 1，普通投流用 2。
pub fn play_url_type(light_up: bool) -> i32 {
    if light_up {
        1
    } else {
        2
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn music_api_models_are_case_insensitive_and_force_url_wins() {
        assert!(should_use_music_api("l05b", false));
        assert!(should_use_music_api(" L05C ", false));
        assert!(should_use_music_api("X8S", false));
        assert!(should_use_music_api("K03", false));
        assert!(!should_use_music_api("L05B", true));
        assert!(!should_use_music_api("", false));
    }

    #[test]
    fn unknown_models_default_to_play_url() {
        assert!(!should_use_music_api("S12_UNKNOWN", false));
        assert!(!should_use_music_api("UNKNOWN", false));
        assert!(needs_pre_stop_before_music("k03"));
        assert!(!needs_pre_stop_before_music("L05B"));
        assert_eq!(play_url_type(true), 1);
        assert_eq!(play_url_type(false), 2);
    }
}
