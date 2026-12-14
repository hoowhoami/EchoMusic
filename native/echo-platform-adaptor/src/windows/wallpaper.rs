//! 桌面壁纸层：把 Electron 窗口挂到 Explorer 的桌面（WorkerW）上，并回报
//! 「这块屏的前台窗口是否最大化」，供主进程决定停画还是满帧。
//!
//! 挂载顺序沿用任务栏歌词的结论：先 SetParent 再补样式，且必须先安装
//! window_lifecycle，否则桌面层被 Explorer 重建时本进程会 CHECK 崩溃。
use napi::{
    bindgen_prelude::Function,
    threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode, UnknownReturnValue},
    Status,
};
use napi_derive::napi;
use std::{
    ffi::c_void,
    sync::{
        atomic::{AtomicBool, AtomicI32, Ordering},
        Arc,
    },
    thread,
    time::Duration,
};
use windows::{
    core::{w, BOOL},
    Win32::{
        Foundation::{HWND, LPARAM, RECT},
        Graphics::Gdi::{MonitorFromWindow, HMONITOR, MONITOR_DEFAULTTONEAREST},
        UI::{
            Shell::{
                SHQueryUserNotificationState, QUNS_PRESENTATION_MODE, QUNS_RUNNING_D3D_FULL_SCREEN,
            },
            WindowsAndMessaging::*,
        },
    },
};

type Callback = ThreadsafeFunction<
    WallpaperMonitorState,
    UnknownReturnValue,
    WallpaperMonitorState,
    Status,
    false,
>;

/// 壁纸所在显示器当前该不该停画。
///
/// 只看「前台窗口是否在这块屏上最大化」：前台窗口最大化时整块屏被盖住，壁纸
/// 没有观众，冻结页面即可；只是有窗口遮挡（拖动、普通窗口、半屏贴靠）不影响。
#[napi(object)]
pub struct WallpaperMonitorState {
    /// 前台窗口就在这块屏上、且处于最大化。
    pub foreground_maximized: bool,
    /// 窗口句柄是否还有效。桌面层被 Explorer 重建时子窗口会被一起销毁，
    /// 而 Electron 侧不一定收到通知，靠这里报给主进程去重建。
    pub alive: bool,
}

/// 采样间隔的合法区间（毫秒）：太快会不停唤醒渲染层，太慢则切换最大化后要等很久才恢复。
const INTERVAL_MIN_MS: i32 = 120;
const INTERVAL_MAX_MS: i32 = 5000;

fn parse_handle(handle: &str) -> napi::Result<HWND> {
    let value = handle
        .parse::<usize>()
        .map_err(|_| napi::Error::from_reason("Invalid window handle"))?;
    let hwnd = HWND(value as *mut c_void);
    if value == 0 || !unsafe { IsWindow(Some(hwnd)).as_bool() } {
        return Err(napi::Error::from_reason(
            "Wallpaper window no longer exists",
        ));
    }
    Ok(hwnd)
}

unsafe extern "system" fn probe_desktop(top: HWND, lparam: LPARAM) -> BOOL {
    let found = lparam.0 as *mut isize;
    // 图标窗口 SHELLDLL_DefView 所在顶层窗口的**后面**才是可挂载的 WorkerW。
    if let Ok(view) = FindWindowExW(Some(top), None, w!("SHELLDLL_DefView"), None) {
        if !view.0.is_null() {
            if let Ok(worker) = FindWindowExW(None, Some(top), w!("WorkerW"), None) {
                if !worker.0.is_null() {
                    *found = worker.0 as isize;
                    return BOOL(0);
                }
            }
        }
    }
    BOOL(1)
}

/// 让 Explorer 生成挂载用的 WorkerW，然后返回它。
unsafe fn find_host() -> Option<HWND> {
    let progman = FindWindowW(w!("Progman"), None)
        .ok()
        .filter(|hwnd| !hwnd.0.is_null());
    let Some(progman) = progman else {
        return None;
    };
    // 0x052C + (0xD, 1)：让 Explorer 把桌面拆出一个独立的 WorkerW。
    // 只发这一组参数（与 EchoMusicNext 一致）：另一组旧参数 (0, 0) 在桌面已被
    // 壁纸引擎等第三方程序接管时会再次触发 Explorer 重排，可能破坏现有的桌面层结构。
    let mut result = 0usize;
    let _ = SendMessageTimeoutW(
        progman,
        0x052C,
        windows::Win32::Foundation::WPARAM(0xD),
        LPARAM(1),
        SMTO_NORMAL,
        1000,
        Some(&mut result as *mut usize),
    );
    thread::sleep(Duration::from_millis(80));
    // 壁纸引擎接管桌面后常见的形态：Progman 自己同时挂着图标窗口 SHELLDLL_DefView
    // 和一个 WorkerW 子窗口。此时直接挂到 Progman（排序时插到图标窗口下面），就位于
    // 桌面图标之下、该 WorkerW 之上，能盖住引擎画面；挂进那个 WorkerW 只会被它压住。
    if let Ok(view) = FindWindowExW(Some(progman), None, w!("SHELLDLL_DefView"), None) {
        if !view.0.is_null() {
            if let Ok(worker) = FindWindowExW(Some(progman), None, w!("WorkerW"), None) {
                if !worker.0.is_null() {
                    return Some(progman);
                }
            }
        }
    }
    // Win10/11 通用：图标窗口 SHELLDLL_DefView 所在顶层窗口后面那个 WorkerW。
    let mut found = 0isize;
    let _ = EnumWindows(
        Some(probe_desktop),
        LPARAM(&mut found as *mut isize as isize),
    );
    if found != 0 {
        return Some(HWND(found as *mut c_void));
    }
    // 部分配置下 WorkerW 直接是 Progman 的子窗口。
    if let Ok(child) = FindWindowExW(Some(progman), None, w!("WorkerW"), None) {
        if !child.0.is_null() {
            return Some(child);
        }
    }
    // 最后兜底挂到 Progman 自己。
    Some(progman)
}

/// 把窗口挂到桌面层。找不到宿主窗口时直接抛错，调用方按失败处理（重试/销毁窗口）。
#[napi]
pub fn wallpaper_attach(handle: String) -> napi::Result<()> {
    let child = parse_handle(&handle)?;
    unsafe {
        // 与任务栏歌词相同的宿主契约保护：桌面被 Explorer 重建时补发 WM_DESTROY。
        super::taskbar::window_lifecycle::install(child)?;
        let host =
            find_host().ok_or_else(|| napi::Error::from_reason("找不到桌面宿主窗口（WorkerW）"))?;
        let style = GetWindowLongPtrW(child, GWL_STYLE);
        let ex = GetWindowLongPtrW(child, GWL_EXSTYLE);
        SetParent(child, Some(host)).map_err(|error| napi::Error::from_reason(error.message()))?;
        // 挂成子窗口：去掉弹出式边框，并禁止激活、不在任务栏出现。
        let popup = WS_POPUP.0 as isize;
        let caption = WS_CAPTION.0 as isize;
        let child_flag = WS_CHILD.0 as isize;
        SetWindowLongPtrW(child, GWL_STYLE, (style & !popup & !caption) | child_flag);
        let no_activate = WS_EX_NOACTIVATE.0 as isize;
        let tool_window = WS_EX_TOOLWINDOW.0 as isize;
        let app_window = WS_EX_APPWINDOW.0 as isize;
        SetWindowLongPtrW(
            child,
            GWL_EXSTYLE,
            (ex | no_activate | tool_window) & !app_window,
        );
        // 挂到 Progman 时插到图标窗口（SHELLDLL_DefView）下面，桌面图标仍在壁纸上层；
        // 挂到独立 WorkerW 时置于同宿主子窗口顶部（HWND_TOP），才能压住壁纸引擎等
        // 第三方桌面窗口——用 HWND_BOTTOM 会被已有/后建的引擎画面盖住，永远看不见。
        let mut insert_after = Some(HWND_TOP);
        if class_name(host) == "Progman" {
            // 找不到图标窗口时退回原来的底部行为，避免盖住可能存在的桌面子窗口。
            insert_after = Some(HWND_BOTTOM);
            if let Ok(view) = FindWindowExW(Some(host), None, w!("SHELLDLL_DefView"), None) {
                if !view.0.is_null() {
                    insert_after = Some(view);
                }
            }
        }
        SetWindowPos(
            child,
            insert_after,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED | SWP_SHOWWINDOW,
        )
        .ok();
        Ok(())
    }
}

/// 子窗口坐标相对**当前父窗口**换算。父窗口每次都现查：桌面宿主被 Explorer
/// 重建、窗口换了父窗口、或者挂载时机和摆放时机交错时，缓存下来的句柄会过期。
unsafe fn parent_origin(child: HWND) -> (i32, i32) {
    let parent = GetParent(child).unwrap_or_default();
    let mut origin = RECT::default();
    if !parent.0.is_null() {
        let _ = GetWindowRect(parent, &mut origin);
    }
    (origin.left, origin.top)
}

/// 摆放壁纸窗口时保持挂载阶段定下的 Z 序（SWP_NOZORDER）：不能再指定 HWND_BOTTOM，
/// 独立 WorkerW 里同时还有壁纸引擎等第三方桌面窗口时，压到底会被直接盖住；也不能
/// 每次置顶，挂到 Progman 时那样会盖住桌面图标。
unsafe fn apply_rect(child: HWND, x: i32, y: i32, width: i32, height: i32) {
    let (origin_x, origin_y) = parent_origin(child);
    SetWindowPos(
        child,
        None,
        x - origin_x,
        y - origin_y,
        width.max(1),
        height.max(1),
        SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_NOZORDER | SWP_SHOWWINDOW,
    )
    .ok();
}
/// 按屏幕坐标摆放壁纸窗口（会换算成宿主的客户区坐标）。
#[napi]
pub fn wallpaper_resize(
    handle: String,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
) -> napi::Result<()> {
    let child = parse_handle(&handle)?;
    unsafe { apply_rect(child, x, y, width, height) };
    Ok(())
}

/// 解挂：先隐藏再 SetParent(None)，与任务栏歌词的退出顺序一致。
#[napi]
pub fn wallpaper_detach(handle: String) -> napi::Result<()> {
    let child = parse_handle(&handle)?;
    unsafe {
        let _ = ShowWindow(child, SW_HIDE);
        let _ = SetParent(child, None);
        let style = GetWindowLongPtrW(child, GWL_STYLE);
        SetWindowLongPtrW(
            child,
            GWL_STYLE,
            (style & !(WS_CHILD.0 as isize)) | WS_POPUP.0 as isize,
        );
        let ex = GetWindowLongPtrW(child, GWL_EXSTYLE);
        let mask = (WS_EX_NOACTIVATE.0 | WS_EX_TOOLWINDOW.0) as isize;
        SetWindowLongPtrW(child, GWL_EXSTYLE, ex & !mask);
    }
    Ok(())
}

unsafe fn class_name(hwnd: HWND) -> String {
    let mut buffer = [0u16; 64];
    let len = GetClassNameW(hwnd, &mut buffer);
    String::from_utf16_lossy(&buffer[..len.max(0) as usize])
}

/// 前台窗口是否在这块显示器上最大化。
///
/// 「前台」取 GetForegroundWindow：用户正在交互的那个窗口。最大化用它判定，
/// 而不是比较窗口矩形：最大化窗口在任务栏/自动隐藏任务栏下的矩形各不相同，
/// IsZoomed 才是系统口径。多屏时只认落在同一块显示器上的前台窗口，
/// 一块屏的前台最大化不会让另一块屏停画。
unsafe fn is_foreground_maximized(foreground: HWND, monitor: HMONITOR) -> bool {
    if foreground.0.is_null() {
        return false;
    }
    if !IsWindowVisible(foreground).as_bool() || IsIconic(foreground).as_bool() {
        return false;
    }
    if MonitorFromWindow(foreground, MONITOR_DEFAULTTONEAREST) != monitor {
        return false;
    }
    IsZoomed(foreground).as_bool()
}

/// 采样一次这块屏的状态。只回答「前台窗口是否最大化」与「窗口是否还活着」。
unsafe fn measure(child: HWND) -> WallpaperMonitorState {
    let monitor = MonitorFromWindow(child, MONITOR_DEFAULTTONEAREST);
    WallpaperMonitorState {
        foreground_maximized: is_foreground_maximized(GetForegroundWindow(), monitor),
        alive: true,
    }
}

/// 当前是否有独占全屏的程序在跑（D3D 全屏 / 演示模式）。
///
/// 不需要任何窗口句柄：壁纸窗口被销毁期间也要能问出「现在该不该创建壁纸」，
/// 所以它不能挂在 WallpaperMonitor 上，由主进程定时轮询。
#[napi]
pub fn is_exclusive_fullscreen() -> bool {
    // 只读系统通知状态，没有指针参数。
    let state = unsafe { SHQueryUserNotificationState() };
    match state {
        Ok(state) => state == QUNS_RUNNING_D3D_FULL_SCREEN || state == QUNS_PRESENTATION_MODE,
        Err(_) => false,
    }
}

fn run(child: usize, stopped: Arc<AtomicBool>, interval: Arc<AtomicI32>, callback: Callback) {
    let hwnd = HWND(child as *mut c_void);
    let mut last: Option<bool> = None;
    while !stopped.load(Ordering::Acquire) {
        // 句柄没了说明桌面层被重建（显示桌面、切虚拟桌面、Explorer 重启），
        // 挂在它下面的子窗口会被系统直接销毁；这个线程本来就在跑，顺手报一次。
        if !unsafe { IsWindow(Some(hwnd)).as_bool() } {
            let _ = callback.call(
                WallpaperMonitorState {
                    foreground_maximized: false,
                    alive: false,
                },
                ThreadsafeFunctionCallMode::NonBlocking,
            );
            break;
        }
        let state = unsafe { measure(hwnd) };
        if last != Some(state.foreground_maximized) {
            last = Some(state.foreground_maximized);
            let _ = callback.call(state, ThreadsafeFunctionCallMode::NonBlocking);
        }
        thread::sleep(Duration::from_millis(
            interval.load(Ordering::Acquire).max(INTERVAL_MIN_MS) as u64,
        ));
    }
}

/// 前台状态监控：只在「前台是否最大化」变化时回调，避免每秒唤醒渲染层。
#[napi]
pub struct WallpaperMonitor {
    stopped: Arc<AtomicBool>,
    interval: Arc<AtomicI32>,
    child: usize,
}

#[napi]
impl WallpaperMonitor {
    #[napi(
        constructor,
        ts_args_type = "handle: string, intervalMs: number, callback: (state: WallpaperMonitorState) => void"
    )]
    pub fn new(
        handle: String,
        interval_ms: i32,
        callback: Function<WallpaperMonitorState, UnknownReturnValue>,
    ) -> napi::Result<Self> {
        let child = parse_handle(&handle)?.0 as usize;
        let callback: Callback = callback
            .build_threadsafe_function::<WallpaperMonitorState>()
            .build_callback(|ctx| Ok(ctx.value))?;
        let stopped = Arc::new(AtomicBool::new(false));
        let interval = Arc::new(AtomicI32::new(
            interval_ms.clamp(INTERVAL_MIN_MS, INTERVAL_MAX_MS),
        ));
        let (flag, tick) = (stopped.clone(), interval.clone());
        thread::Builder::new()
            .name("echo-wallpaper-foreground".into())
            .spawn(move || run(child, flag, tick, callback))
            .map_err(|error| napi::Error::from_reason(error.to_string()))?;
        Ok(Self {
            stopped,
            interval,
            child,
        })
    }

    /// 调整采样间隔（毫秒）。
    #[napi]
    pub fn set_interval(&self, interval_ms: i32) {
        self.interval.store(
            interval_ms.clamp(INTERVAL_MIN_MS, INTERVAL_MAX_MS),
            Ordering::Release,
        );
    }

    #[napi]
    pub fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
    }

    /// 壁纸窗口句柄（十进制字符串），便于日志与调试。
    #[napi(getter)]
    pub fn handle(&self) -> String {
        self.child.to_string()
    }
}
