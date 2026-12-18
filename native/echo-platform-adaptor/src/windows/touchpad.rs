//! 精确式触控板原始输入：绕过 Chromium 的轴向锁定，直接读取每根手指的触点坐标。
//!
//! 背景：Chromium 为触控板创建的 DirectManipulation 视口写死了
//! `RAILS_X | RAILS_Y`（见 content/browser/renderer_host/direct_manipulation_helper_win.cc），
//! 手势起步时大体沿某一轴就锁在这条轴上，另一方向的细微位移在系统层被清零，
//! 网页 wheel 事件里根本拿不到。这里用 Raw Input 注册 Digitizer / Touch Pad
//! 顶层集合（Usage Page 0x0D / Usage 0x05），在独立线程的消息窗口上接收 WM_INPUT，
//! 按设备的 HID 报告描述符解析触点。
//!
//! 约束：
//! - 只读不拦截：注册 Raw Input 不会影响系统手势，也不影响 Chromium 自己的滚动。
//! - 每个进程的每个顶层集合只能有一个接收窗口，所以同一时刻只允许一个 TouchpadMonitor；
//!   旧实例的注销必须在新实例注册之前完成，否则 RIDEV_REMOVE 会把新注册一并撤掉。
//! - 只在前台窗口属于本进程时回调，应用在后台时不唤醒 JS；失去前台时补发一帧空触点，
//!   让订阅方结束进行中的手势。
use napi::{
    bindgen_prelude::Function,
    threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode, UnknownReturnValue},
    Status,
};
use napi_derive::napi;
use std::{
    cell::RefCell,
    collections::{BTreeMap, HashMap},
    ffi::c_void,
    mem::size_of,
    sync::{
        atomic::{AtomicBool, AtomicIsize, Ordering},
        mpsc, Arc,
    },
    thread,
    time::Duration,
};
use windows::{
    core::w,
    Win32::{
        Devices::HumanInterfaceDevice::{
            HidP_GetButtonCaps, HidP_GetCaps, HidP_GetUsageValue, HidP_GetUsages,
            HidP_GetValueCaps, HidP_Input, HidP_MaxUsageListLength, HIDP_BUTTON_CAPS, HIDP_CAPS,
            HIDP_STATUS_SUCCESS, HIDP_VALUE_CAPS, PHIDP_PREPARSED_DATA,
        },
        Foundation::{
            GetLastError, ERROR_CLASS_ALREADY_EXISTS, HANDLE, HINSTANCE, HWND, LPARAM, LRESULT,
            WPARAM,
        },
        System::{LibraryLoader::GetModuleHandleW, Threading::GetCurrentProcessId},
        UI::{Input::*, WindowsAndMessaging::*},
    },
};

type Callback =
    ThreadsafeFunction<TouchpadFrame, UnknownReturnValue, TouchpadFrame, Status, false, true>;

// HID 用途常量（HID Usage Tables 1.4）
const PAGE_GENERIC_DESKTOP: u16 = 0x01;
const PAGE_DIGITIZER: u16 = 0x0D;
const USAGE_TOUCH_PAD: u16 = 0x05;
const USAGE_X: u16 = 0x30;
const USAGE_Y: u16 = 0x31;
const USAGE_TIP_SWITCH: u16 = 0x42;
const USAGE_CONFIDENCE: u16 = 0x47;
const USAGE_CONTACT_ID: u16 = 0x51;
const USAGE_CONTACT_COUNT: u16 = 0x54;
const USAGE_SCAN_TIME: u16 = 0x56;

/// 精确式触控板规范最多 5 个触点，留一些余量防止异常报告撑爆内存。
const MAX_CONTACTS: usize = 10;
/// 单条报告里一次读取的按键用途上限。
const MAX_USAGE_LIST: usize = 32;

const CLASS_NAME: windows::core::PCWSTR = w!("EchoMusicTouchpadRawInputSink");

/// 进程内是否已有监听在运行（含正在注销中的旧实例）。
static ACTIVE: AtomicBool = AtomicBool::new(false);

/// 单个触点。坐标已按设备逻辑范围归一化到 0..1，原点在触控板左上角。
#[napi(object)]
pub struct TouchpadContact {
    /// 设备分配的触点 ID：同一根手指在抬起前保持不变。
    pub id: u32,
    pub x: f64,
    pub y: f64,
    /// 手指是否仍接触表面；为 false 的触点是本帧抬起的手指。
    pub tip: bool,
    /// 设备是否认为这是有意触摸（手掌误触时为 false）；设备不报告该字段时恒为 true。
    pub confident: bool,
}

/// 一帧完整的触点集合。
#[napi(object)]
pub struct TouchpadFrame {
    /// 设备句柄（十进制字符串），多块触控板时用于区分来源。
    pub device: String,
    /// 本帧全部触点，抬起中的手指以 tip=false 出现在最后一帧；设备全部抬手后通常直接停报，
    /// 空数组只在本进程失去前台时补发（实测 Windows 精确式触控板不发全空报告）。
    pub contacts: Vec<TouchpadContact>,
    /// 设备扫描时间，单位 100 微秒，16 位回绕；设备不报告时缺省。
    pub scan_time: Option<u32>,
    /// 触控板物理宽度（毫米）；描述符未给出物理单位时缺省。
    pub width_mm: Option<f64>,
    /// 触控板物理高度（毫米）；描述符未给出物理单位时缺省。
    pub height_mm: Option<f64>,
}

#[derive(Clone, Copy)]
struct Axis {
    logical_min: i32,
    logical_max: i32,
    bit_size: u16,
    extent_mm: Option<f64>,
}

impl Axis {
    fn from_caps(caps: &HIDP_VALUE_CAPS) -> Self {
        // UnitsExp 低 4 位是有符号指数（补码）。
        let exponent = {
            let nibble = (caps.UnitsExp & 0xF) as i32;
            if nibble >= 8 {
                nibble - 16
            } else {
                nibble
            }
        };
        // 0x11 = SI 线性长度（厘米），0x13 = 英制线性长度（英寸）。
        let mm_per_unit = match caps.Units {
            0x11 => Some(10.0),
            0x13 => Some(25.4),
            _ => None,
        };
        let span = caps.PhysicalMax as f64 - caps.PhysicalMin as f64;
        let extent_mm = mm_per_unit
            .filter(|_| span > 0.0)
            .map(|mm| span * 10f64.powi(exponent) * mm)
            // 过滤明显错误的描述符：触控板不会小于 1 毫米或大于 1 米。
            .filter(|value| value.is_finite() && *value > 1.0 && *value < 1000.0);
        Self {
            logical_min: caps.LogicalMin,
            logical_max: caps.LogicalMax,
            bit_size: caps.BitSize,
            extent_mm,
        }
    }

    /// 逻辑最小值为负时按位宽做符号扩展（HidP_GetUsageValue 返回的是原始位）。
    fn signed(&self, raw: u32) -> i64 {
        if self.logical_min < 0 && self.bit_size > 0 && self.bit_size < 32 {
            let shift = 32 - self.bit_size as u32;
            (((raw << shift) as i32) >> shift) as i64
        } else {
            raw as i64
        }
    }

    fn normalize(&self, raw: u32) -> f64 {
        let min = self.logical_min as f64;
        let span = self.logical_max as f64 - min;
        if span <= 0.0 {
            return 0.0;
        }
        ((self.signed(raw) as f64 - min) / span).clamp(0.0, 1.0)
    }
}

/// 报告里的一个手指逻辑集合。
struct Slot {
    link: u16,
    x: Axis,
    y: Axis,
    has_id: bool,
    has_confidence: bool,
}

struct Device {
    /// 预解析数据，用 u64 存放以保证对齐。
    preparsed: Vec<u64>,
    slots: Vec<Slot>,
    count_link: Option<u16>,
    scan_link: Option<u16>,
    max_usages: u32,
    width_mm: Option<f64>,
    height_mm: Option<f64>,
    /// 混合模式（一帧拆成多条报告）下的组帧状态：本帧应有的触点数与已收到的触点。
    expected: usize,
    pending: Vec<TouchpadContact>,
    pending_scan: Option<u32>,
}

impl Device {
    fn preparsed(&self) -> PHIDP_PREPARSED_DATA {
        PHIDP_PREPARSED_DATA(self.preparsed.as_ptr() as isize)
    }
}

struct SinkState {
    callback: Callback,
    /// None 表示该设备不是可解析的精确式触控板，后续报告直接丢弃。
    devices: HashMap<isize, Option<Device>>,
    /// 上一次回调时前台是否属于本进程。
    foreground: bool,
    /// 是否只在本进程处于前台时回调（诊断时可关闭）。
    foreground_only: bool,
}

thread_local! {
    // 只在监听线程上访问：窗口过程与消息循环都跑在这个线程。
    static SINK: RefCell<Option<SinkState>> = const { RefCell::new(None) };
}

fn usage_range(min: u16, max: u16, usage: u16) -> bool {
    min <= usage && usage <= max
}

/// 读取设备预解析数据并定位各手指集合的 X/Y、触点 ID、触点数与扫描时间。
unsafe fn build_device(handle: HANDLE) -> Option<Device> {
    let mut size = 0u32;
    if GetRawInputDeviceInfoW(Some(handle), RIDI_PREPARSEDDATA, None, &mut size) != 0 || size == 0
    {
        return None;
    }
    let mut preparsed = vec![0u64; (size as usize).div_ceil(8)];
    let read = GetRawInputDeviceInfoW(
        Some(handle),
        RIDI_PREPARSEDDATA,
        Some(preparsed.as_mut_ptr() as *mut c_void),
        &mut size,
    );
    if read == 0 || read == u32::MAX {
        return None;
    }
    let pp = PHIDP_PREPARSED_DATA(preparsed.as_ptr() as isize);

    let mut caps = HIDP_CAPS::default();
    if HidP_GetCaps(pp, &mut caps) != HIDP_STATUS_SUCCESS {
        return None;
    }
    if caps.UsagePage != PAGE_DIGITIZER || caps.Usage != USAGE_TOUCH_PAD {
        return None;
    }

    let mut value_len = caps.NumberInputValueCaps;
    let mut values = vec![HIDP_VALUE_CAPS::default(); value_len as usize];
    if value_len == 0
        || HidP_GetValueCaps(HidP_Input, values.as_mut_ptr(), &mut value_len, pp)
            != HIDP_STATUS_SUCCESS
    {
        return None;
    }
    values.truncate(value_len as usize);

    let mut button_len = caps.NumberInputButtonCaps;
    let mut buttons = vec![HIDP_BUTTON_CAPS::default(); button_len as usize];
    if button_len > 0
        && HidP_GetButtonCaps(HidP_Input, buttons.as_mut_ptr(), &mut button_len, pp)
            != HIDP_STATUS_SUCCESS
    {
        button_len = 0;
    }
    buttons.truncate(button_len as usize);

    #[derive(Default)]
    struct Partial {
        x: Option<Axis>,
        y: Option<Axis>,
        has_id: bool,
        has_confidence: bool,
    }
    let mut links: BTreeMap<u16, Partial> = BTreeMap::new();
    let mut count_link = None;
    let mut scan_link = None;

    for value in &values {
        let (min, max) = if value.IsRange {
            (value.Anonymous.Range.UsageMin, value.Anonymous.Range.UsageMax)
        } else {
            (value.Anonymous.NotRange.Usage, value.Anonymous.NotRange.Usage)
        };
        let link = value.LinkCollection;
        match value.UsagePage {
            PAGE_GENERIC_DESKTOP => {
                if usage_range(min, max, USAGE_X) {
                    links.entry(link).or_default().x = Some(Axis::from_caps(value));
                }
                if usage_range(min, max, USAGE_Y) {
                    links.entry(link).or_default().y = Some(Axis::from_caps(value));
                }
            }
            PAGE_DIGITIZER => {
                if usage_range(min, max, USAGE_CONTACT_ID) {
                    links.entry(link).or_default().has_id = true;
                }
                if usage_range(min, max, USAGE_CONTACT_COUNT) {
                    count_link = Some(link);
                }
                if usage_range(min, max, USAGE_SCAN_TIME) {
                    scan_link = Some(link);
                }
            }
            _ => {}
        }
    }
    for button in &buttons {
        if button.UsagePage != PAGE_DIGITIZER {
            continue;
        }
        let (min, max) = if button.IsRange {
            (button.Anonymous.Range.UsageMin, button.Anonymous.Range.UsageMax)
        } else {
            (button.Anonymous.NotRange.Usage, button.Anonymous.NotRange.Usage)
        };
        if usage_range(min, max, USAGE_CONFIDENCE) {
            links.entry(button.LinkCollection).or_default().has_confidence = true;
        }
    }

    let slots: Vec<Slot> = links
        .into_iter()
        .filter_map(|(link, partial)| {
            Some(Slot {
                link,
                x: partial.x?,
                y: partial.y?,
                has_id: partial.has_id,
                has_confidence: partial.has_confidence,
            })
        })
        .take(MAX_CONTACTS)
        .collect();
    if slots.is_empty() {
        return None;
    }
    let width_mm = slots[0].x.extent_mm;
    let height_mm = slots[0].y.extent_mm;
    let max_usages = HidP_MaxUsageListLength(HidP_Input, Some(PAGE_DIGITIZER), pp)
        .clamp(1, MAX_USAGE_LIST as u32);

    Some(Device {
        preparsed,
        slots,
        count_link,
        scan_link,
        max_usages,
        width_mm,
        height_mm,
        expected: 0,
        pending: Vec::with_capacity(MAX_CONTACTS),
        pending_scan: None,
    })
}

unsafe fn read_value(
    pp: PHIDP_PREPARSED_DATA,
    page: u16,
    link: u16,
    usage: u16,
    report: &[u8],
) -> Option<u32> {
    let mut value = 0u32;
    let status = HidP_GetUsageValue(HidP_Input, page, Some(link), usage, &mut value, pp, report);
    (status == HIDP_STATUS_SUCCESS).then_some(value)
}

/// 读取手指集合里的按下态用途，返回（是否接触，是否可信）。
unsafe fn read_buttons(
    pp: PHIDP_PREPARSED_DATA,
    slot: &Slot,
    max_usages: u32,
    report: &mut [u8],
) -> (bool, bool) {
    let mut list = [0u16; MAX_USAGE_LIST];
    let mut len = max_usages;
    let status = HidP_GetUsages(
        HidP_Input,
        PAGE_DIGITIZER,
        Some(slot.link),
        list.as_mut_ptr(),
        &mut len,
        pp,
        report,
    );
    if status != HIDP_STATUS_SUCCESS {
        return (false, !slot.has_confidence);
    }
    let active = &list[..(len as usize).min(MAX_USAGE_LIST)];
    (
        active.contains(&USAGE_TIP_SWITCH),
        !slot.has_confidence || active.contains(&USAGE_CONFIDENCE),
    )
}

fn make_frame(
    handle: isize,
    device: &Device,
    contacts: Vec<TouchpadContact>,
    scan_time: Option<u32>,
) -> TouchpadFrame {
    TouchpadFrame {
        device: handle.to_string(),
        contacts,
        scan_time,
        width_mm: device.width_mm,
        height_mm: device.height_mm,
    }
}

/// 解析一条 HID 报告，凑齐一帧时放进 frames。
///
/// 精确式触控板有两种上报方式：一条报告带全部触点（并行模式），或一帧拆成多条报告
/// （混合模式）。混合模式下只有第一条报告的 Contact Count 非零，后续报告为 0，
/// 按「本帧应有触点数」累计到齐再出帧。
unsafe fn handle_report(
    handle: isize,
    device: &mut Device,
    report: &mut [u8],
    frames: &mut Vec<TouchpadFrame>,
) {
    let pp = device.preparsed();
    let count = match device.count_link {
        // 读不到触点数说明这条报告不是触点报告（例如同一集合下的其他报告 ID）。
        Some(link) => match read_value(pp, PAGE_DIGITIZER, link, USAGE_CONTACT_COUNT, report) {
            Some(value) => Some(value as usize),
            None => return,
        },
        None => None,
    };
    let scan = device
        .scan_link
        .and_then(|link| read_value(pp, PAGE_DIGITIZER, link, USAGE_SCAN_TIME, report));

    match count {
        Some(n) if n > 0 => {
            device.expected = n.min(MAX_CONTACTS);
            device.pending.clear();
            device.pending_scan = scan;
        }
        Some(_) => {
            if device.expected == 0 {
                // 不在组帧中又报 0 个触点：所有手指都已离开。
                frames.push(make_frame(handle, device, Vec::new(), scan));
                return;
            }
        }
        None => {
            // 不报告触点数的非标设备：每条报告独立成帧。
            device.expected = device.slots.len();
            device.pending.clear();
            device.pending_scan = scan;
        }
    }

    let remaining = device.expected.saturating_sub(device.pending.len());
    for (index, slot) in device.slots.iter().enumerate().take(remaining) {
        let Some(raw_x) = read_value(pp, PAGE_GENERIC_DESKTOP, slot.link, USAGE_X, report) else {
            continue;
        };
        let Some(raw_y) = read_value(pp, PAGE_GENERIC_DESKTOP, slot.link, USAGE_Y, report) else {
            continue;
        };
        let id = if slot.has_id {
            read_value(pp, PAGE_DIGITIZER, slot.link, USAGE_CONTACT_ID, report)
                .unwrap_or(index as u32)
        } else {
            index as u32
        };
        let (tip, confident) = read_buttons(pp, slot, device.max_usages, report);
        // 非标设备没有触点数，只能靠接触位区分有效集合。
        if count.is_none() && !tip {
            continue;
        }
        device.pending.push(TouchpadContact {
            id,
            x: slot.x.normalize(raw_x),
            y: slot.y.normalize(raw_y),
            tip,
            confident,
        });
    }

    if count.is_none() || device.pending.len() >= device.expected {
        let contacts = std::mem::take(&mut device.pending);
        let scan_time = device.pending_scan.take();
        device.expected = 0;
        frames.push(make_frame(handle, device, contacts, scan_time));
    }
}

unsafe fn foreground_is_ours() -> bool {
    let foreground = GetForegroundWindow();
    if foreground.0.is_null() {
        return false;
    }
    let mut pid = 0u32;
    GetWindowThreadProcessId(foreground, Some(&mut pid));
    pid == GetCurrentProcessId()
}

unsafe fn on_input(lparam: LPARAM) {
    let input = HRAWINPUT(lparam.0 as *mut c_void);
    let header_size = size_of::<RAWINPUTHEADER>() as u32;
    let mut size = 0u32;
    if GetRawInputData(input, RID_INPUT, None, &mut size, header_size) != 0 || size == 0 {
        return;
    }
    let mut buffer = vec![0u64; (size as usize).div_ceil(8)];
    let read = GetRawInputData(
        input,
        RID_INPUT,
        Some(buffer.as_mut_ptr() as *mut c_void),
        &mut size,
        header_size,
    );
    if read == u32::MAX || (read as usize) < size_of::<RAWINPUTHEADER>() {
        return;
    }
    let raw = &*(buffer.as_ptr() as *const RAWINPUT);
    if raw.header.dwType != RIM_TYPEHID.0 {
        return;
    }
    let hid = &raw.data.hid;
    let report_size = hid.dwSizeHid as usize;
    let report_count = hid.dwCount as usize;
    if report_size == 0 || report_count == 0 {
        return;
    }
    let base = buffer.as_mut_ptr() as *mut u8;
    let offset = (hid.bRawData.as_ptr() as usize) - (base as usize);
    let total = report_size.saturating_mul(report_count);
    if offset.saturating_add(total) > read as usize {
        return;
    }
    let bytes = std::slice::from_raw_parts_mut(base.add(offset), total);
    let handle = raw.header.hDevice.0 as isize;

    SINK.with(|slot| {
        let mut guard = slot.borrow_mut();
        let Some(state) = guard.as_mut() else {
            return;
        };
        let device = state
            .devices
            .entry(handle)
            .or_insert_with(|| build_device(HANDLE(handle as *mut c_void)));
        let Some(device) = device.as_mut() else {
            return;
        };

        let mut frames = Vec::new();
        for report in bytes.chunks_exact_mut(report_size) {
            handle_report(handle, device, report, &mut frames);
        }
        if frames.is_empty() {
            return;
        }

        if !state.foreground_only || foreground_is_ours() {
            state.foreground = true;
            for frame in frames {
                let _ = state
                    .callback
                    .call(frame, ThreadsafeFunctionCallMode::NonBlocking);
            }
        } else if state.foreground {
            // 刚失去前台：补发一帧空触点让订阅方结束手势，之后静默。
            state.foreground = false;
            device.expected = 0;
            device.pending.clear();
            let frame = make_frame(handle, device, Vec::new(), None);
            let _ = state
                .callback
                .call(frame, ThreadsafeFunctionCallMode::NonBlocking);
        }
    });
}

unsafe fn unregister() {
    let device = RAWINPUTDEVICE {
        usUsagePage: PAGE_DIGITIZER,
        usUsage: USAGE_TOUCH_PAD,
        dwFlags: RIDEV_REMOVE,
        // 注销时目标窗口必须为空。
        hwndTarget: HWND::default(),
    };
    let _ = RegisterRawInputDevices(&[device], size_of::<RAWINPUTDEVICE>() as u32);
}

unsafe extern "system" fn sink_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match message {
        WM_INPUT => {
            on_input(lparam);
            // 系统要求 WM_INPUT 交给 DefWindowProc 做缓冲区清理。
            DefWindowProcW(hwnd, message, wparam, lparam)
        }
        WM_INPUT_DEVICE_CHANGE => {
            if wparam.0 as u32 == GIDC_REMOVAL {
                let handle = lparam.0;
                SINK.with(|slot| {
                    if let Some(state) = slot.borrow_mut().as_mut() {
                        state.devices.remove(&handle);
                    }
                });
            }
            LRESULT(0)
        }
        WM_CLOSE => {
            unregister();
            let _ = DestroyWindow(hwnd);
            LRESULT(0)
        }
        WM_DESTROY => {
            PostQuitMessage(0);
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, message, wparam, lparam),
    }
}

unsafe fn create_sink() -> Result<HWND, String> {
    let instance: HINSTANCE = GetModuleHandleW(None)
        .map_err(|error| error.message())?
        .into();
    let class = WNDCLASSW {
        lpfnWndProc: Some(sink_proc),
        hInstance: instance,
        lpszClassName: CLASS_NAME,
        ..Default::default()
    };
    if RegisterClassW(&class) == 0 && GetLastError() != ERROR_CLASS_ALREADY_EXISTS {
        return Err("注册触控板消息窗口类失败".into());
    }
    let hwnd = CreateWindowExW(
        WINDOW_EX_STYLE(0),
        CLASS_NAME,
        w!("EchoMusicTouchpad"),
        WINDOW_STYLE(0),
        0,
        0,
        0,
        0,
        Some(HWND_MESSAGE),
        None,
        Some(instance),
        None,
    )
    .map_err(|error| error.message())?;
    if hwnd.0.is_null() {
        return Err("创建触控板消息窗口失败".into());
    }
    let device = RAWINPUTDEVICE {
        usUsagePage: PAGE_DIGITIZER,
        usUsage: USAGE_TOUCH_PAD,
        // INPUTSINK：窗口不在前台也接收（消息窗口永远不在前台），前台过滤在回调前自己做；
        // DEVNOTIFY：设备拔出时清理缓存的描述符。
        dwFlags: RIDEV_INPUTSINK | RIDEV_DEVNOTIFY,
        hwndTarget: hwnd,
    };
    if let Err(error) = RegisterRawInputDevices(&[device], size_of::<RAWINPUTDEVICE>() as u32) {
        let _ = DestroyWindow(hwnd);
        return Err(format!("注册触控板原始输入失败: {}", error.message()));
    }
    Ok(hwnd)
}

fn run(
    callback: Callback,
    foreground_only: bool,
    ready: mpsc::Sender<Result<(), String>>,
    stopped: Arc<AtomicBool>,
    window: Arc<AtomicIsize>,
) {
    unsafe {
        let hwnd = match create_sink() {
            Ok(hwnd) => hwnd,
            Err(error) => {
                ACTIVE.store(false, Ordering::Release);
                let _ = ready.send(Err(error));
                return;
            }
        };
        SINK.with(|slot| {
            *slot.borrow_mut() = Some(SinkState {
                callback,
                devices: HashMap::new(),
                foreground: false,
                foreground_only,
            })
        });
        window.store(hwnd.0 as isize, Ordering::Release);
        let _ = ready.send(Ok(()));
        // stop() 可能在窗口创建完成前就被调用（此时还拿不到句柄），这里补一次关闭。
        if stopped.load(Ordering::Acquire) {
            let _ = PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
        }

        let mut message = MSG::default();
        // GetMessageW 出错时返回 -1，不能直接当布尔值用。
        while GetMessageW(&mut message, None, 0, 0).0 > 0 {
            DispatchMessageW(&message);
        }

        SINK.with(|slot| slot.borrow_mut().take());
        // 注销已在 WM_CLOSE 里完成，此后新实例才能安全注册。
        ACTIVE.store(false, Ordering::Release);
    }
}

/// 本机是否接有精确式触控板（Raw Input 可见的 Digitizer / Touch Pad 顶层集合）。
#[napi]
pub fn has_precision_touchpad() -> bool {
    unsafe {
        let item_size = size_of::<RAWINPUTDEVICELIST>() as u32;
        let mut count = 0u32;
        if GetRawInputDeviceList(None, &mut count, item_size) == u32::MAX || count == 0 {
            return false;
        }
        let mut list = vec![RAWINPUTDEVICELIST::default(); count as usize];
        let got = GetRawInputDeviceList(Some(list.as_mut_ptr()), &mut count, item_size);
        if got == u32::MAX {
            return false;
        }
        list.truncate(got as usize);
        list.iter()
            .filter(|entry| entry.dwType == RIM_TYPEHID)
            .any(|entry| {
                let mut info = RID_DEVICE_INFO {
                    cbSize: size_of::<RID_DEVICE_INFO>() as u32,
                    ..Default::default()
                };
                let mut size = info.cbSize;
                let read = GetRawInputDeviceInfoW(
                    Some(entry.hDevice),
                    RIDI_DEVICEINFO,
                    Some(&mut info as *mut RID_DEVICE_INFO as *mut c_void),
                    &mut size,
                );
                read != 0
                    && read != u32::MAX
                    && info.Anonymous.hid.usUsagePage == PAGE_DIGITIZER
                    && info.Anonymous.hid.usUsage == USAGE_TOUCH_PAD
            })
    }
}

/// 触控板原始触点监听。同一进程同一时刻只能有一个实例。
#[napi]
pub struct TouchpadMonitor {
    stopped: Arc<AtomicBool>,
    window: Arc<AtomicIsize>,
}

#[napi]
impl TouchpadMonitor {
    /// foreground_only 缺省为 true：只在本进程处于前台时回调。传 false 仅用于诊断
    /// （例如在没有窗口的 Node 进程里验证解析），宿主正式链路不应关闭。
    #[napi(
        constructor,
        ts_args_type = "callback: (frame: TouchpadFrame) => void, foregroundOnly?: boolean"
    )]
    pub fn new(
        callback: Function<TouchpadFrame, UnknownReturnValue>,
        foreground_only: Option<bool>,
    ) -> napi::Result<Self> {
        let foreground_only = foreground_only.unwrap_or(true);
        // 旧实例可能还在注销中：短暂等待它的线程退出，避免它的 RIDEV_REMOVE 撤掉新注册。
        let mut acquired = false;
        for _ in 0..50 {
            if ACTIVE
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                acquired = true;
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        if !acquired {
            return Err(napi::Error::from_reason("已有触控板监听在运行"));
        }

        let callback: Callback = match callback
            .build_threadsafe_function::<TouchpadFrame>()
            .weak::<true>()
            .build_callback(|ctx| Ok(ctx.value))
        {
            Ok(callback) => callback,
            Err(error) => {
                ACTIVE.store(false, Ordering::Release);
                return Err(error);
            }
        };
        let stopped = Arc::new(AtomicBool::new(false));
        let window = Arc::new(AtomicIsize::new(0));
        let (ready_tx, ready_rx) = mpsc::channel();
        let (flag, slot) = (stopped.clone(), window.clone());
        if let Err(error) = thread::Builder::new()
            .name("echo-touchpad-raw-input".into())
            .spawn(move || run(callback, foreground_only, ready_tx, flag, slot))
        {
            ACTIVE.store(false, Ordering::Release);
            return Err(napi::Error::from_reason(error.to_string()));
        }

        match ready_rx.recv_timeout(Duration::from_secs(3)) {
            Ok(Ok(())) => Ok(Self { stopped, window }),
            Ok(Err(reason)) => Err(napi::Error::from_reason(reason)),
            Err(_) => {
                // 线程迟迟没有就绪：标记停止，线程就绪后会自行关闭并释放占用。
                stopped.store(true, Ordering::Release);
                Err(napi::Error::from_reason("触控板监听线程启动超时"))
            }
        }
    }

    /// 停止监听。可重复调用；注销在监听线程上异步完成。
    #[napi]
    pub fn stop(&self) {
        if self.stopped.swap(true, Ordering::AcqRel) {
            return;
        }
        let hwnd = self.window.load(Ordering::Acquire);
        if hwnd != 0 {
            unsafe {
                let _ = PostMessageW(
                    Some(HWND(hwnd as *mut c_void)),
                    WM_CLOSE,
                    WPARAM(0),
                    LPARAM(0),
                );
            }
        }
    }
}

impl Drop for TouchpadMonitor {
    fn drop(&mut self) {
        self.stop();
    }
}
