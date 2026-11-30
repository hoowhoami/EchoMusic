use libloading::{Library, Symbol};
use std::ffi::{c_char, c_void, CStr, CString};
use std::path::Path;
use std::ptr::NonNull;

pub const PROVIDER_ABI_VERSION: u32 = 2;
// These values describe the physical output context, not an effect module.
pub const PROVIDER_MODE_HEADPHONE: u32 = 0;
pub const PROVIDER_MODE_SPEAKER: u32 = 1;
#[derive(Clone, Debug, Default)]
pub struct ProviderDescriptor {
    pub id: String,
    pub version: String,
    pub latency_frames: u32,
    pub preferred_block_frames: u32,
    pub max_channels: u32,
    pub manifest_json: String,
    pub state_json: String,
}

impl ProviderDescriptor {
    pub fn presentation_latency_frames(&self) -> u32 {
        self.latency_frames.saturating_sub(initial_padding_frames(
            &self.state_json,
            self.latency_frames,
        ))
    }
}

#[repr(C)]
pub struct EchoDspConfig {
    pub abi_version: u32,
    pub sample_rate: u32,
    pub channels: u32,
    pub preferred_block_frames: u32,
    pub mode: u32,
    pub resource_json: *const c_char,
    pub preset_json: *const c_char,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct EchoDspInfo {
    pub abi_version: u32,
    pub latency_frames: u32,
    pub preferred_block_frames: u32,
    pub max_channels: u32,
    pub provider_id: *const c_char,
    pub provider_version: *const c_char,
    pub manifest_json: *const c_char,
    pub state_json: *const c_char,
}

#[repr(C)]
pub struct EchoDspApi {
    pub abi_version: u32,
    pub create: Option<unsafe extern "C" fn(*const EchoDspConfig, *mut EchoDspInfo) -> *mut c_void>,
    pub process: Option<unsafe extern "C" fn(*mut c_void, *mut f32, u32, u32) -> i32>,
    pub drain: Option<unsafe extern "C" fn(*mut c_void, *mut f32, u32, *mut u32) -> i32>,
    pub reset: Option<unsafe extern "C" fn(*mut c_void) -> i32>,
    pub configure: Option<unsafe extern "C" fn(*mut c_void, *const c_char) -> i32>,
    pub get_state_json: Option<unsafe extern "C" fn(*mut c_void) -> *const c_char>,
    pub destroy: Option<unsafe extern "C" fn(*mut c_void)>,
}

type GetApi = unsafe extern "C" fn() -> *const EchoDspApi;

pub struct NativeDspProvider {
    library: Library,
    api: NonNull<EchoDspApi>,
    instance: NonNull<c_void>,
    info: EchoDspInfo,
    // Copy borrowed state while valid; descriptors use the owned snapshot.
    state_json: String,
    drain_iteration_limit: u32,
    output_padding: ProviderOutputPadding,
}

#[derive(Default)]
struct ProviderOutputPadding {
    declared: u32,
    remaining: usize,
    effect_id: Option<String>,
    epoch: u64,
    input_frames: u64,
    output_frames: u64,
}

impl ProviderOutputPadding {
    fn update(&mut self, state: &str, latency: u32) {
        let declared = initial_padding_frames(state, latency);
        let effect_id = serde_json::from_str::<serde_json::Value>(state)
            .ok()
            .and_then(|value| value.get("effect")?.get("id")?.as_str().map(str::to_owned));
        if declared != self.declared || effect_id != self.effect_id {
            self.declared = declared;
            self.remaining = declared as usize;
            self.effect_id = effect_id;
            self.epoch = self.epoch.wrapping_add(1);
            self.input_frames = 0;
            self.output_frames = 0;
        }
    }

    fn trim(&mut self, samples: &mut Vec<f32>, channels: usize) {
        let channels = channels.max(1);
        let frames = self.remaining.min(samples.len() / channels);
        if frames != 0 {
            let skipped = frames * channels;
            samples.copy_within(skipped.., 0);
            samples.truncate(samples.len() - skipped);
            self.remaining -= frames;
        }
        self.output_frames = self.input_frames.min(
            self.output_frames
                .saturating_add((samples.len() / channels) as u64),
        );
    }
}

unsafe impl Send for NativeDspProvider {}

impl NativeDspProvider {
    pub fn load(
        path: &Path,
        sample_rate: u32,
        channels: u32,
        mode: u32,
        preset_json: Option<&str>,
        resource_json: Option<&str>,
    ) -> Result<Self, String> {
        let library = unsafe {
            Library::new(path).map_err(|error| format!("failed to load DSP provider: {error}"))?
        };
        let get_api: Symbol<GetApi> = unsafe {
            library
                .get(b"echo_dsp_get_api\0")
                .map_err(|error| format!("DSP provider has no echo_dsp_get_api: {error}"))?
        };
        let api_ptr = unsafe { get_api() };
        let api = NonNull::new(api_ptr as *mut EchoDspApi)
            .ok_or_else(|| "DSP provider returned a null API".to_string())?;
        let api_ref = unsafe { api.as_ref() };
        if api_ref.abi_version != PROVIDER_ABI_VERSION {
            return Err(format!(
                "unsupported DSP provider ABI: expected {}, got {}",
                PROVIDER_ABI_VERSION, api_ref.abi_version
            ));
        }
        let create = api_ref
            .create
            .ok_or_else(|| "DSP provider API has no create function".to_string())?;
        if api_ref.process.is_none()
            || api_ref.drain.is_none()
            || api_ref.reset.is_none()
            || api_ref.configure.is_none()
            || api_ref.get_state_json.is_none()
            || api_ref.destroy.is_none()
        {
            return Err("DSP provider API is incomplete".to_string());
        }

        let preset = c_string(preset_json)?;
        let resource_json = c_string(resource_json)?;
        let config = EchoDspConfig {
            abi_version: PROVIDER_ABI_VERSION,
            sample_rate,
            channels,
            preferred_block_frames: 512,
            mode,
            resource_json: optional_ptr(resource_json.as_ref()),
            preset_json: optional_ptr(preset.as_ref()),
        };
        let mut info = EchoDspInfo::default();
        let instance = unsafe { create(&config, &mut info) };
        let instance =
            NonNull::new(instance).ok_or_else(|| "DSP provider create failed".to_string())?;
        if info.abi_version != 0 && info.abi_version != PROVIDER_ABI_VERSION {
            unsafe { api_ref.destroy.expect("validated destroy")(instance.as_ptr()) };
            return Err("DSP provider returned an incompatible instance ABI".to_string());
        }
        if info.max_channels != 0 && channels > info.max_channels {
            unsafe { api_ref.destroy.expect("validated destroy")(instance.as_ptr()) };
            return Err(format!(
                "DSP provider supports at most {} channels, requested {}",
                info.max_channels, channels
            ));
        }
        let mut output_padding = ProviderOutputPadding::default();
        output_padding.update(
            provider_string(info.state_json)
                .as_deref()
                .unwrap_or_default(),
            info.latency_frames,
        );
        Ok(Self {
            library,
            api,
            instance,
            info,
            state_json: provider_string(info.state_json).unwrap_or_default(),
            drain_iteration_limit: 64.max((u64::from(sample_rate) * 6).div_ceil(4096) as u32),
            output_padding,
        })
    }

    pub fn info(&self) -> EchoDspInfo {
        self.info
    }

    pub fn presentation_latency_frames(&self) -> u32 {
        self.info
            .latency_frames
            .saturating_sub(self.output_padding.declared)
    }

    /// Discard only padding explicitly declared by the Provider. This runs
    /// before tempo/output conversion, including on short-track drain output.
    pub fn trim_output_padding(&mut self, samples: &mut Vec<f32>, channels: usize) {
        self.output_padding.trim(samples, channels);
    }

    pub fn source_frame_accounting(&self) -> Option<(u64, u64)> {
        (self.output_padding.declared > 0)
            .then_some((self.output_padding.epoch, self.output_padding.input_frames))
    }

    pub fn drain_pending_source(
        &mut self,
        output: &mut Vec<f32>,
        channels: usize,
    ) -> Result<(), String> {
        let pending = self
            .output_padding
            .input_frames
            .saturating_sub(self.output_padding.output_frames);
        let limit = pending.saturating_add(self.output_padding.remaining as u64);
        self.drain_limited(output, channels, Some(limit))
    }

    pub fn descriptor(&self) -> ProviderDescriptor {
        ProviderDescriptor {
            id: provider_string(self.info.provider_id).unwrap_or_default(),
            version: provider_string(self.info.provider_version).unwrap_or_default(),
            latency_frames: self.info.latency_frames,
            preferred_block_frames: self.info.preferred_block_frames,
            max_channels: self.info.max_channels,
            manifest_json: provider_string(self.info.manifest_json).unwrap_or_default(),
            state_json: self.state_json.clone(),
        }
    }

    pub fn process(&mut self, samples: &mut [f32], channels: usize) -> Result<(), String> {
        let api = unsafe { self.api.as_ref() };
        let process = api.process.expect("validated process");
        let frames = samples.len() / channels.max(1);
        let result = unsafe {
            process(
                self.instance.as_ptr(),
                samples.as_mut_ptr(),
                frames as u32,
                channels as u32,
            )
        };
        if result < 0 {
            Err(format!("DSP provider process failed: {result}"))
        } else {
            self.output_padding.input_frames = self
                .output_padding
                .input_frames
                .saturating_add(frames as u64);
            Ok(())
        }
    }

    pub fn reset(&mut self) -> Result<(), String> {
        let api = unsafe { self.api.as_ref() };
        let result = unsafe { api.reset.expect("validated reset")(self.instance.as_ptr()) };
        if result < 0 {
            Err(format!("DSP provider reset failed: {result}"))
        } else {
            self.output_padding.remaining = self.output_padding.declared as usize;
            self.output_padding.epoch = self.output_padding.epoch.wrapping_add(1);
            self.output_padding.input_frames = 0;
            self.output_padding.output_frames = 0;
            Ok(())
        }
    }

    pub fn configure(&mut self, preset_json: &str) -> Result<(), String> {
        let value = c_string(Some(preset_json))?;
        let api = unsafe { self.api.as_ref() };
        let result = unsafe {
            api.configure.expect("validated configure")(
                self.instance.as_ptr(),
                value
                    .as_ref()
                    .expect("configure JSON must be present")
                    .as_ptr(),
            )
        };
        if result < 0 {
            return Err(format!("DSP provider configure failed: {result}"));
        }
        self.refresh_state()
    }

    pub fn refresh_state(&mut self) -> Result<(), String> {
        let api = unsafe { self.api.as_ref() };
        let state = unsafe {
            api.get_state_json.expect("validated get_state_json")(self.instance.as_ptr())
        };
        if state.is_null() {
            return Err("DSP provider returned a null state JSON".to_string());
        }
        // 指针只在本次调用内有效：立刻复制为自有字符串，不保存裸指针。
        let state_text = provider_string(state).unwrap_or_default();
        self.state_json = state_text.clone();
        // ABI v2's create-time info is a snapshot. Presets can change the
        // processing delay without recreating the instance; newer engines
        // publish their current delay in state JSON. Older engines retain
        // their existing info value when this optional field is absent.
        if let Some(latency) = state_latency_frames(&state_text) {
            self.info.latency_frames = latency;
        }
        self.output_padding
            .update(&state_text, self.info.latency_frames);
        Ok(())
    }

    pub fn drain(&mut self, output: &mut Vec<f32>, channels: usize) -> Result<(), String> {
        self.drain_limited(output, channels, None)
    }

    fn drain_limited(
        &mut self,
        output: &mut Vec<f32>,
        channels: usize,
        mut limit: Option<u64>,
    ) -> Result<(), String> {
        let api = unsafe { self.api.as_ref() };
        let drain = api.drain.expect("validated drain");
        let channels = channels.max(1);
        let capacity_frames = 4096u32;
        let mut buffer = vec![0.0f32; capacity_frames as usize * channels];
        // Bound non-terminating providers without truncating high-rate tails:
        // at least 64 blocks, scaled to six seconds at the negotiated rate.
        let mut iterations = 0u32;
        loop {
            let capacity_frames = limit
                .map(|remaining| remaining.min(capacity_frames as u64) as u32)
                .unwrap_or(capacity_frames);
            if capacity_frames == 0 {
                return Ok(());
            }
            iterations += 1;
            if iterations > self.drain_iteration_limit {
                return Err(format!(
                    "DSP provider drain exceeded {} iterations without completing",
                    self.drain_iteration_limit
                ));
            }
            let mut written_frames = 0u32;
            let result = unsafe {
                drain(
                    self.instance.as_ptr(),
                    buffer.as_mut_ptr(),
                    capacity_frames,
                    &mut written_frames,
                )
            };
            if result < 0 {
                return Err(format!("DSP provider drain failed: {result}"));
            }
            if written_frames == 0 {
                return Ok(());
            }
            output.extend_from_slice(&buffer[..written_frames as usize * channels]);
            if let Some(remaining) = limit.as_mut() {
                *remaining = remaining.saturating_sub(written_frames as u64);
            }
            if written_frames < capacity_frames {
                return Ok(());
            }
        }
    }
}

impl Drop for NativeDspProvider {
    fn drop(&mut self) {
        let api = unsafe { self.api.as_ref() };
        unsafe { api.destroy.expect("validated destroy")(self.instance.as_ptr()) };
        let _ = &self.library;
    }
}

fn c_string(value: Option<&str>) -> Result<Option<CString>, String> {
    value
        .map(|value| {
            CString::new(value).map_err(|_| "DSP provider config contains NUL".to_string())
        })
        .transpose()
}

fn optional_ptr(value: Option<&CString>) -> *const c_char {
    value.map_or(std::ptr::null(), |value| value.as_ptr())
}

fn state_latency_frames(state: &str) -> Option<u32> {
    let value: serde_json::Value = serde_json::from_str(state).ok()?;
    u32::try_from(value.get("latencyFrames")?.as_u64()?).ok()
}

fn initial_padding_frames(state: &str, latency: u32) -> u32 {
    let padding = serde_json::from_str::<serde_json::Value>(state)
        .ok()
        .and_then(|value| value.get("initialPaddingFrames")?.as_u64())
        .and_then(|value| u32::try_from(value).ok())
        .filter(|&padding| padding <= latency);
    padding.unwrap_or_default()
}

#[allow(dead_code)]
fn provider_string(value: *const c_char) -> Option<String> {
    (!value.is_null()).then(|| {
        unsafe { CStr::from_ptr(value) }
            .to_string_lossy()
            .into_owned()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn declared_padding_preserves_first_music_frame_across_chunks_and_metadata_refresh() {
        let state = r#"{"effect":{"id":"model"},"initialPaddingFrames":3}"#;
        let mut padding = ProviderOutputPadding::default();
        padding.update(state, 3);
        padding.input_frames = 8;
        let mut first = vec![0.0; 4];
        padding.trim(&mut first, 2);
        assert!(first.is_empty());
        padding.update(state, 3);
        assert_eq!(padding.remaining, 1);
        let mut next = vec![0.0, 0.0, 0.25, -0.25, 0.5, -0.5];
        padding.trim(&mut next, 2);
        assert_eq!(next, vec![0.25, -0.25, 0.5, -0.5]);
        assert_eq!(padding.output_frames, 2);
        let mut actual_silence = vec![0.0; 4];
        padding.trim(&mut actual_silence, 2);
        assert_eq!(actual_silence.len(), 4);
        padding.update(r#"{"effect":{"id":"other"},"initialPaddingFrames":3}"#, 3);
        assert_eq!(padding.remaining, 3);
        assert_eq!(padding.input_frames, 0);
    }

    #[test]
    fn padding_is_opt_in_bounded_by_latency_and_removed_from_presentation_delay() {
        let descriptor = ProviderDescriptor {
            latency_frames: 512,
            state_json: r#"{"initialPaddingFrames":256}"#.into(),
            ..ProviderDescriptor::default()
        };
        assert_eq!(descriptor.presentation_latency_frames(), 256);
        for state in [
            "{}",
            "not JSON",
            r#"{"initialPaddingFrames":-1}"#,
            r#"{"initialPaddingFrames":1.5}"#,
            r#"{"initialPaddingFrames":"256"}"#,
            r#"{"initialPaddingFrames":513}"#,
            r#"{"initialPaddingFrames":4294967296}"#,
        ] {
            assert_eq!(initial_padding_frames(state, 512), 0, "{state}");
        }
        let mut padding = ProviderOutputPadding::default();
        let mut samples = vec![0.0, 0.0, 0.25, -0.25];
        padding.trim(&mut samples, 2);
        assert_eq!(samples, vec![0.0, 0.0, 0.25, -0.25]);
    }

    #[test]
    fn state_latency_is_optional_nonnegative_integer() {
        assert_eq!(state_latency_frames(r#"{"latencyFrames":256}"#), Some(256));
        assert_eq!(state_latency_frames(r#"{"latencyFrames":0}"#), Some(0));
        for state in [
            "{}",
            "not JSON",
            r#"{"opaque":{"latencyFrames":256}}"#,
            r#"{"latencyFrames":null}"#,
            r#"{"latencyFrames":"256"}"#,
            r#"{"latencyFrames":-1}"#,
            r#"{"latencyFrames":1.5}"#,
            r#"{"latencyFrames":4294967296}"#,
        ] {
            assert_eq!(state_latency_frames(state), None, "{state}");
        }
    }
}
