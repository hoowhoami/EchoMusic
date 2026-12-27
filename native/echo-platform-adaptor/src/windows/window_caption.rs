//! Windows 原生标题栏能力：Win11 贴靠布局命中测试与原生系统菜单状态对齐。
//!
//! 与 Qt 参考实现不同，Electron 的网页渲染在 `Chrome_RenderWidgetHostHWND` 等子窗口上，
//! 子窗口的 `HandleNcHitTestMessage` 直接调用父窗口的 C++ `OnNCHitTest` 而不经过父窗口过程。
//! 因此在父 HWND 与直接子 HWND 上各挂一层 `SetWindowSubclass`：
//! 子 HWND 命中最大化按钮矩形时返回 `HTTRANSPARENT`（Chromium 为 WCO 贴靠预留的原生通道），
//! Windows 会把后续命中测试与 `WM_NC*` 鼠标消息交回父 HWND，父子类再返回 `HTMAXBUTTON`。
//!
//! 右键系统菜单本身复用 Electron/Chromium 的原生 `system-context-menu` 链路
//! （`GetSystemMenu` + `TrackPopupMenu` + `WM_SYSCOMMAND`，自带主循环嵌套消息泵）。
//! 这里绝不改写 GWL_STYLE（Electron 无边框样式带 WS_CAPTION 但无 WS_SYSMENU；补 WS_SYSMENU 会凑成
//! WS_OVERLAPPEDWINDOW 导致 DWM 在自绘标题栏上叠加绘制原生按钮）。只按参考口径修正 WM_INITMENU
//! 菜单项启用态，并把菜单循环内部发出的 SC_MAXIMIZE/SC_RESTORE 转交 BrowserWindow.maximize()/
//! 菜单项启用态。GetSystemMenu 在无 WS_SYSMENU 时同样有效。
//! 透明窗口没有 WS_MAXIMIZEBOX，但 Electron 仍按工作区模拟最大化，由调用方传入
//! `emulated_maximize` 让菜单的「最大化」保持可用，命令经回调走同一条模拟路径。
//!
//! 菜单循环内部发出的 SC_MAXIMIZE/SC_RESTORE 每轮嵌套只转交一条：转交后 JS 调用
//! BrowserWindow.maximize() 会在同一轮模态循环（菜单尚未关闭、标题栏拖动中）内再次发出
//! 同名命令，若继续转交会形成「回调 → 最大化 → 拦截 → 回调」的空转循环。
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use std::cell::Cell;
use std::ffi::c_void;

type SubclassProc =
    unsafe extern "system" fn(*mut c_void, u32, usize, isize, usize, usize) -> isize;

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct WinPoint {
    x: i32,
    y: i32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct WinRect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[repr(C)]
struct TrackMouseEvent {
    cb_size: u32,
    flags: u32,
    hwnd_track: *mut c_void,
    hover_time: u32,
}

#[link(name = "comctl32")]
extern "system" {
    fn SetWindowSubclass(hwnd: *mut c_void, proc: SubclassProc, id: usize, data: usize) -> i32;
    fn GetWindowSubclass(hwnd: *mut c_void, proc: SubclassProc, id: usize, data: *mut usize)
        -> i32;
    fn RemoveWindowSubclass(hwnd: *mut c_void, proc: SubclassProc, id: usize) -> i32;
    fn DefSubclassProc(hwnd: *mut c_void, message: u32, wparam: usize, lparam: isize) -> isize;
}

#[link(name = "user32")]
extern "system" {
    fn IsWindow(hwnd: *mut c_void) -> i32;
    fn IsChild(parent: *mut c_void, child: *mut c_void) -> i32;
    fn GetWindow(hwnd: *mut c_void, command: u32) -> *mut c_void;
    fn GetWindowLongW(hwnd: *mut c_void, index: i32) -> i32;
    fn EnableMenuItem(menu: *mut c_void, id: u32, enable: u32) -> i32;
    fn SetMenuDefaultItem(menu: *mut c_void, item_id: u32, by_pos: u32) -> i32;
    fn SendMessageW(hwnd: *mut c_void, msg: u32, wparam: usize, lparam: isize) -> isize;
    fn DefWindowProcW(hwnd: *mut c_void, msg: u32, wparam: usize, lparam: isize) -> isize;
    fn GetCursorPos(point: *mut WinPoint) -> i32;
    fn WindowFromPoint(point: WinPoint) -> *mut c_void;
    fn ScreenToClient(hwnd: *mut c_void, point: *mut WinPoint) -> i32;
    fn GetClientRect(hwnd: *mut c_void, rect: *mut WinRect) -> i32;
    fn PtInRect(rect: *const WinRect, point: WinPoint) -> i32;
    fn GetCapture() -> *mut c_void;
    fn TrackMouseEvent(event: *mut TrackMouseEvent) -> i32;
}

const GWL_STYLE: i32 = -16;
const WS_THICKFRAME: i32 = 0x0004_0000;
const WS_MINIMIZEBOX: i32 = 0x0002_0000;
const WS_MAXIMIZEBOX: i32 = 0x0001_0000;

const HTMAXBUTTON: isize = 9;
const HTTRANSPARENT: isize = -1;
const MK_LBUTTON: usize = 0x0001;
const GW_CHILD: u32 = 5;
const GW_HWNDNEXT: u32 = 2;
const WM_CREATE: u32 = 1;

const WM_PARENTNOTIFY: u32 = 0x0210;
const WM_NCDESTROY: u32 = 0x0082;
const WM_NCHITTEST: u32 = 0x0084;
const WM_NCMOUSEMOVE: u32 = 0x00a0;
const WM_NCLBUTTONDOWN: u32 = 0x00a1;
const WM_NCLBUTTONUP: u32 = 0x00a2;
const WM_NCLBUTTONDBLCLK: u32 = 0x00a3;
const WM_MOUSEMOVE: u32 = 0x0200;
const WM_LBUTTONDOWN: u32 = 0x0201;
const WM_LBUTTONUP: u32 = 0x0202;
const WM_NCMOUSELEAVE: u32 = 0x02a2;
const WM_MOUSELEAVE: u32 = 0x02a3;
const WM_SYSCOMMAND: u32 = 0x0112;
const WM_INITMENU: u32 = 0x0116;

const TME_LEAVE: u32 = 0x0000_0002;
const TME_NONCLIENT: u32 = 0x0000_0010;

const SC_SIZE: u32 = 0xf000;
const SC_MOVE: u32 = 0xf010;
const SC_MINIMIZE: u32 = 0xf020;
const SC_MAXIMIZE: u32 = 0xf030;
const SC_RESTORE: u32 = 0xf120;
const MF_BYCOMMAND: u32 = 0;
const MF_ENABLED: u32 = 0;
const MF_GRAYED: u32 = 1;

const ROOT_SUBCLASS_ID: usize = 0x4543_4853; // "ECHS"
const CHILD_SUBCLASS_ID: usize = 0x4543_4854; // "ECHT"

thread_local! {
    static DEFPROC_DEPTH: Cell<usize> = const { Cell::new(0) };
}

struct RootCaptionState {
    snap_layouts: bool,
    /// 透明窗口：Electron 按工作区模拟最大化，菜单「最大化」不受 WS_MAXIMIZEBOX 限制。
    emulated_maximize: bool,
    maximized: bool,
    fullscreen: bool,
    interaction_suspended: bool,
    snap_hover: bool,
    /// 本轮嵌套消息循环内已转交过一条最大化类系统命令，后续同名命令视为 JS 侧的回声。
    menu_command_forwarded: bool,
    rects: Vec<WindowCaptionRect>,
    on_sys_maximize: ThreadsafeFunction<bool>,
    children: Vec<usize>,
}

#[napi(object)]
#[derive(Clone)]
pub struct WindowCaptionRect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

fn parse_hwnd(value: &str) -> Option<*mut c_void> {
    let address = value.parse::<usize>().ok()?;
    if address == 0 {
        None
    } else {
        Some(address as *mut c_void)
    }
}

fn low_word(value: isize) -> i32 {
    (value as usize & 0xffff) as u16 as i16 as i32
}

fn high_word(value: isize) -> i32 {
    ((value as usize >> 16) & 0xffff) as u16 as i16 as i32
}

fn pack_client_point(x: i32, y: i32) -> isize {
    (((y as u32 & 0xffff) << 16) | (x as u32 & 0xffff)) as i32 as isize
}

fn point_from_lparam(lparam: isize) -> WinPoint {
    WinPoint {
        x: low_word(lparam),
        y: high_word(lparam),
    }
}

fn rects_contain(rects: &[WindowCaptionRect], x: i32, y: i32) -> bool {
    rects
        .iter()
        .any(|rect| x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom)
}

/// 与 Next 原生系统菜单启用口径一致：最大化/移动/大小/最小化按最大化态与样式位决定。
/// 模拟最大化的透明窗口没有 WS_MAXIMIZEBOX，其「最大化」按 emulated_maximize 放行。
fn menu_item_allowed(command: u32, maximized: bool, style: i32, emulated_maximize: bool) -> bool {
    match command {
        SC_RESTORE => maximized,
        SC_MOVE => !maximized,
        SC_SIZE => !maximized && style & WS_THICKFRAME != 0,
        SC_MAXIMIZE => !maximized && (emulated_maximize || style & WS_MAXIMIZEBOX != 0),
        SC_MINIMIZE => style & WS_MINIMIZEBOX != 0,
        _ => false,
    }
}

/// 嵌套消息循环内的最大化类系统命令如何处理。
#[derive(Debug, PartialEq, Eq)]
enum MenuCommandDecision {
    /// 来自原生菜单循环：吞下并异步转交 JS。
    Forward,
    /// 本轮已转交过一条，这条是 JS 侧 maximize()/unmaximize() 的回声，吞下即可。
    Suppress,
    /// 非嵌套路径（JS 或系统直接发出），交给默认处理。
    PassThrough,
}

fn menu_command_decision(nested: bool, already_forwarded: bool) -> MenuCommandDecision {
    if !nested {
        MenuCommandDecision::PassThrough
    } else if already_forwarded {
        MenuCommandDecision::Suppress
    } else {
        MenuCommandDecision::Forward
    }
}

/// 在 DefSubclassProc 外层维护嵌套深度，用于区分「菜单循环内发出的系统命令」
/// 与 BrowserWindow.maximize() 自身经 ExecuteSystemMenuCommand 发出的同名命令。
unsafe fn root_defproc(hwnd: *mut c_void, message: u32, wparam: usize, lparam: isize) -> isize {
    DEFPROC_DEPTH.with(|depth| depth.set(depth.get() + 1));
    let result = DefSubclassProc(hwnd, message, wparam, lparam);
    DEFPROC_DEPTH.with(|depth| depth.set(depth.get() - 1));
    result
}

fn track_mouse(hwnd: *mut c_void, flags: u32) -> bool {
    let mut event = TrackMouseEvent {
        cb_size: std::mem::size_of::<TrackMouseEvent>() as u32,
        flags,
        hwnd_track: hwnd,
        hover_time: 0,
    };
    unsafe { TrackMouseEvent(&mut event) != 0 }
}

fn root_state_for(hwnd: *mut c_void) -> *mut RootCaptionState {
    let mut data: usize = 0;
    unsafe {
        if hwnd.is_null()
            || GetWindowSubclass(hwnd, root_subclass_proc, ROOT_SUBCLASS_ID, &mut data) == 0
        {
            return std::ptr::null_mut();
        }
    }
    data as *mut RootCaptionState
}

fn belongs_to_window(root: *mut c_void, target: *mut c_void) -> bool {
    !target.is_null() && (target == root || unsafe { IsChild(root, target) != 0 })
}

fn attach_child(child: *mut c_void, root: *mut c_void, state: *mut RootCaptionState) {
    unsafe {
        if state.is_null() || child.is_null() || IsWindow(child) == 0 {
            return;
        }
        let child_key = child as usize;
        if (*state).children.contains(&child_key) {
            return;
        }
        if SetWindowSubclass(child, child_subclass_proc, CHILD_SUBCLASS_ID, root as usize) != 0 {
            (*state).children.push(child_key);
        }
    }
}

fn snap_button_at(
    root: *mut c_void,
    state: *const RootCaptionState,
    screen_x: i32,
    screen_y: i32,
) -> bool {
    unsafe {
        if root.is_null() || state.is_null() {
            return false;
        }
        if !(*state).snap_layouts
            || (*state).fullscreen
            || (*state).interaction_suspended
            || !GetCapture().is_null()
        {
            return false;
        }
        if GetWindowLongW(root, GWL_STYLE) & WS_MAXIMIZEBOX == 0 {
            return false;
        }
        rects_contain(&(*state).rects, screen_x, screen_y)
    }
}

/// 应用 Next 的菜单启用态。必须在 DefSubclassProc 之后调用，
/// 因为 Chromium 的 `OnInitMenu` 与 Electron 透明窗口的 `WM_INITMENU` 钩子都会改写菜单项。
unsafe fn apply_menu_policy(
    hwnd: *mut c_void,
    menu: *mut c_void,
    maximized: bool,
    emulated_maximize: bool,
) {
    if menu.is_null() {
        return;
    }
    let style = GetWindowLongW(hwnd, GWL_STYLE);
    for command in [SC_RESTORE, SC_MOVE, SC_SIZE, SC_MAXIMIZE, SC_MINIMIZE] {
        let flags = MF_BYCOMMAND
            | if menu_item_allowed(command, maximized, style, emulated_maximize) {
                MF_ENABLED
            } else {
                MF_GRAYED
            };
        EnableMenuItem(menu, command, flags);
    }
    SetMenuDefaultItem(menu, if maximized { SC_RESTORE } else { SC_MAXIMIZE }, 0);
}

unsafe extern "system" fn child_subclass_proc(
    hwnd: *mut c_void,
    message: u32,
    wparam: usize,
    lparam: isize,
    _id: usize,
    ref_data: usize,
) -> isize {
    let root = ref_data as *mut c_void;
    if message == WM_NCDESTROY {
        let root_state = root_state_for(root);
        if !root_state.is_null() {
            (*root_state).children.retain(|key| *key != hwnd as usize);
        }
        RemoveWindowSubclass(hwnd, child_subclass_proc, CHILD_SUBCLASS_ID);
        return DefSubclassProc(hwnd, message, wparam, lparam);
    }
    if message == WM_NCHITTEST {
        let point = point_from_lparam(lparam);
        if snap_button_at(root, root_state_for(root), point.x, point.y) {
            // 与 Chromium 为 WCO 预留的路径一致：子窗口对 HTMAXBUTTON 返回 HTTRANSPARENT，
            // user32 随后向父 HWND 查询命中并把非客户区消息直接发给父窗口。
            return HTTRANSPARENT;
        }
    }
    DefSubclassProc(hwnd, message, wparam, lparam)
}

unsafe extern "system" fn root_subclass_proc(
    hwnd: *mut c_void,
    message: u32,
    wparam: usize,
    lparam: isize,
    _id: usize,
    ref_data: usize,
) -> isize {
    let mut state = ref_data as *mut RootCaptionState;
    if message == WM_NCDESTROY {
        if !state.is_null() {
            for child in &(*state).children {
                let child_hwnd = *child as *mut c_void;
                if IsWindow(child_hwnd) != 0 {
                    RemoveWindowSubclass(child_hwnd, child_subclass_proc, CHILD_SUBCLASS_ID);
                }
            }
        }
        RemoveWindowSubclass(hwnd, root_subclass_proc, ROOT_SUBCLASS_ID);
        if !state.is_null() {
            drop(Box::from_raw(state));
        }
        return root_defproc(hwnd, message, wparam, lparam);
    }

    // 任何非嵌套消息都说明上一轮模态循环（系统菜单 / 标题栏拖动）已经结束，重新允许转交。
    if !state.is_null() && DEFPROC_DEPTH.with(|depth| depth.get()) == 0 {
        (*state).menu_command_forwarded = false;
    }

    if message == WM_PARENTNOTIFY && (wparam as u32 & 0xffff) == WM_CREATE {
        if !state.is_null() {
            attach_child(lparam as *mut c_void, hwnd, state);
        }
        return root_defproc(hwnd, message, wparam, lparam);
    }

    // 进入最大化按钮非客户区后 Chromium/Qt 仍可能收到客户区 WM_MOUSELEAVE；
    // 光标还在本窗口最大化按钮上时吞掉离开并改挂非客户区跟踪，防止按钮 hover 闪烁丢失。
    if message == WM_MOUSELEAVE && !state.is_null() && (*state).snap_layouts && !(*state).fullscreen
    {
        let mut cursor = WinPoint::default();
        let at_point = if GetCursorPos(&mut cursor) != 0 {
            WindowFromPoint(cursor)
        } else {
            std::ptr::null_mut()
        };
        if belongs_to_window(hwnd, at_point)
            && snap_button_at(hwnd, state, cursor.x, cursor.y)
            && track_mouse(hwnd, TME_NONCLIENT | TME_LEAVE)
        {
            (*state).snap_hover = true;
            return 0;
        }
        (*state).snap_hover = false;
    }

    // 真实非客户区按键交给 Chromium 客户区消息处理一次，让 DOM 按钮的按下/抬起与 click
    // 走 Vue 自己的 windowControl('maximize')（该路径同时支持透明窗口的模拟最大化），
    // 避免 DefWindowProc 绘制经典按钮或重复派发 SC_MAXIMIZE。
    if !state.is_null()
        && wparam == HTMAXBUTTON as usize
        && (*state).snap_layouts
        && !(*state).fullscreen
        && matches!(
            message,
            WM_NCMOUSEMOVE | WM_NCLBUTTONDOWN | WM_NCLBUTTONDBLCLK | WM_NCLBUTTONUP
        )
    {
        let mut point = point_from_lparam(lparam);
        if ScreenToClient(hwnd, &mut point) != 0 {
            let client = pack_client_point(point.x, point.y);
            if message != WM_NCMOUSEMOVE {
                let release = message == WM_NCLBUTTONUP;
                return SendMessageW(
                    hwnd,
                    if release {
                        WM_LBUTTONUP
                    } else {
                        WM_LBUTTONDOWN
                    },
                    if release { 0 } else { MK_LBUTTON },
                    client,
                );
            }
            (*state).snap_hover = true;
            root_defproc(hwnd, WM_MOUSEMOVE, 0, client);
            track_mouse(hwnd, TME_NONCLIENT | TME_LEAVE);
            return DefWindowProcW(hwnd, message, wparam, lparam);
        }
    }

    if !state.is_null()
        && (*state).snap_hover
        && (message == WM_NCMOUSELEAVE || message == WM_MOUSEMOVE)
    {
        (*state).snap_hover = false;
        if message == WM_NCMOUSELEAVE && GetCapture().is_null() {
            let mut point = WinPoint::default();
            let mut bounds = WinRect::default();
            let valid = GetCursorPos(&mut point) != 0
                && ScreenToClient(hwnd, &mut point) != 0
                && GetClientRect(hwnd, &mut bounds) != 0
                && PtInRect(&bounds, point) != 0;
            let mut screen_cursor = WinPoint::default();
            let at_window = GetCursorPos(&mut screen_cursor) != 0
                && belongs_to_window(hwnd, WindowFromPoint(screen_cursor));
            if !valid || !at_window {
                // 光标已离开窗口：补发客户区离开，让 Chromium 清除按钮 hover。
                return root_defproc(hwnd, WM_MOUSELEAVE, 0, 0);
            }
            track_mouse(hwnd, TME_LEAVE);
            // 吞掉这次非客户区离开，改发一次客户区移动以恢复客户区跟踪。
            let client = pack_client_point(point.x, point.y);
            return root_defproc(hwnd, WM_MOUSEMOVE, 0, client);
        }
        track_mouse(hwnd, TME_LEAVE);
    }

    if message == WM_INITMENU {
        let result = root_defproc(hwnd, message, wparam, lparam);
        // DefSubclassProc 期间窗口可能已被销毁，必须重新查表而不能复用旧指针。
        state = root_state_for(hwnd);
        if !state.is_null() {
            apply_menu_policy(
                hwnd,
                wparam as *mut c_void,
                (*state).maximized,
                (*state).emulated_maximize,
            );
        }
        return result;
    }

    if message == WM_SYSCOMMAND {
        let command = (wparam as u32) & 0xfff0;
        if matches!(command, SC_MAXIMIZE | SC_RESTORE) && !state.is_null() && !(*state).fullscreen {
            let nested = DEFPROC_DEPTH.with(|depth| depth.get()) > 0;
            match menu_command_decision(nested, (*state).menu_command_forwarded) {
                // 菜单循环（TrackPopupMenu / DefWindowProc）在 DefSubclassProc 内部同步发出
                // WM_SYSCOMMAND。仅拦截这类菜单来源命令并异步转交 Electron 的
                // maximize()/unmaximize()，避免递归重入，也不影响透明窗口模拟最大化。
                MenuCommandDecision::Forward => {
                    (*state).menu_command_forwarded = true;
                    (*state).on_sys_maximize.call(
                        Ok(command == SC_RESTORE),
                        ThreadsafeFunctionCallMode::NonBlocking,
                    );
                }
                MenuCommandDecision::Suppress => {}
                MenuCommandDecision::PassThrough => {
                    return root_defproc(hwnd, message, wparam, lparam)
                }
            }
            return 0;
        }
    }

    if message == WM_NCHITTEST {
        let point = point_from_lparam(lparam);
        let hit = snap_button_at(hwnd, state, point.x, point.y);
        if hit {
            return HTMAXBUTTON;
        }
    }

    root_defproc(hwnd, message, wparam, lparam)
}

#[napi]
pub fn install_window_caption(
    hwnd: String,
    snap_layouts: bool,
    emulated_maximize: bool,
    on_sys_maximize: ThreadsafeFunction<bool>,
) -> bool {
    let Some(handle) = parse_hwnd(&hwnd) else {
        return false;
    };
    unsafe {
        if IsWindow(handle) == 0 {
            return false;
        }
        let existing = root_state_for(handle);
        if !existing.is_null() {
            (*existing).snap_layouts = snap_layouts;
            (*existing).emulated_maximize = emulated_maximize;
            (*existing).on_sys_maximize = on_sys_maximize;
            return true;
        }

        // 只挂直接子窗口（Chrome_RenderWidgetHostHWND、Intermediate D3D Window 等），
        // 避免跨层级子窗口在 WM_NCHITTEST 上截断父窗口命中。
        let mut children: Vec<usize> = Vec::new();
        let mut child = GetWindow(handle, GW_CHILD);
        while !child.is_null() {
            children.push(child as usize);
            child = GetWindow(child, GW_HWNDNEXT);
        }

        let state = Box::new(RootCaptionState {
            snap_layouts,
            emulated_maximize,
            maximized: false,
            fullscreen: false,
            interaction_suspended: false,
            snap_hover: false,
            menu_command_forwarded: false,
            rects: Vec::new(),
            on_sys_maximize,
            children: Vec::new(),
        });
        let raw = Box::into_raw(state);
        if SetWindowSubclass(handle, root_subclass_proc, ROOT_SUBCLASS_ID, raw as usize) == 0 {
            drop(Box::from_raw(raw));
            return false;
        }
        for child in children {
            attach_child(child as *mut c_void, handle, raw);
        }
        true
    }
}

#[napi]
pub fn update_window_caption(
    hwnd: String,
    rects: Vec<WindowCaptionRect>,
    maximized: bool,
    fullscreen: bool,
    interaction_suspended: bool,
) -> bool {
    let Some(handle) = parse_hwnd(&hwnd) else {
        return false;
    };
    unsafe {
        if IsWindow(handle) == 0 {
            return false;
        }
        let state = root_state_for(handle);
        if state.is_null() {
            return false;
        }
        (*state).rects = rects
            .into_iter()
            .filter(|rect| rect.right > rect.left && rect.bottom > rect.top)
            .collect();
        (*state).maximized = maximized;
        (*state).fullscreen = fullscreen;
        (*state).interaction_suspended = interaction_suspended;
        if fullscreen || interaction_suspended {
            (*state).snap_hover = false;
        }
        true
    }
}

#[napi]
pub fn uninstall_window_caption(hwnd: String) -> bool {
    let Some(handle) = parse_hwnd(&hwnd) else {
        return false;
    };
    unsafe {
        if IsWindow(handle) == 0 {
            return false;
        }
        let state = root_state_for(handle);
        if state.is_null() {
            return false;
        }
        for child in &(*state).children {
            let child_hwnd = *child as *mut c_void;
            if IsWindow(child_hwnd) != 0 {
                RemoveWindowSubclass(child_hwnd, child_subclass_proc, CHILD_SUBCLASS_ID);
            }
        }
        RemoveWindowSubclass(handle, root_subclass_proc, ROOT_SUBCLASS_ID);
        drop(Box::from_raw(state));
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rects_contain_respects_half_open_edges() {
        let rects = [WindowCaptionRect {
            left: 10,
            top: 20,
            right: 44,
            bottom: 54,
        }];
        assert!(rects_contain(&rects, 10, 20));
        assert!(rects_contain(&rects, 43, 53));
        assert!(!rects_contain(&rects, 44, 30));
        assert!(!rects_contain(&rects, 30, 54));
    }

    #[test]
    fn menu_policy_matches_reference_rules() {
        let restored_style = WS_THICKFRAME | WS_MAXIMIZEBOX | WS_MINIMIZEBOX;
        assert!(!menu_item_allowed(SC_RESTORE, false, restored_style, false));
        assert!(menu_item_allowed(SC_MOVE, false, restored_style, false));
        assert!(menu_item_allowed(SC_SIZE, false, restored_style, false));
        assert!(menu_item_allowed(SC_MAXIMIZE, false, restored_style, false));
        assert!(menu_item_allowed(SC_MINIMIZE, false, restored_style, false));

        assert!(menu_item_allowed(SC_RESTORE, true, restored_style, false));
        assert!(!menu_item_allowed(SC_MOVE, true, restored_style, false));
        assert!(!menu_item_allowed(SC_SIZE, true, restored_style, false));
        assert!(!menu_item_allowed(SC_MAXIMIZE, true, restored_style, false));
        assert!(menu_item_allowed(SC_MINIMIZE, true, restored_style, false));

        // 无 WS_THICKFRAME 时大小禁用、最大化/最小化按各自样式位判定。
        let thin = WS_MAXIMIZEBOX;
        assert!(!menu_item_allowed(SC_SIZE, false, thin, false));
        assert!(menu_item_allowed(SC_MAXIMIZE, false, thin, false));
        assert!(!menu_item_allowed(SC_MINIMIZE, false, thin, false));
    }

    #[test]
    fn transparent_window_keeps_menu_maximize_enabled_only_with_emulated_maximize() {
        // 透明窗口：没有 WS_THICKFRAME / WS_MAXIMIZEBOX，最大化只能靠 Electron 模拟
        let transparent = 0;
        assert!(!menu_item_allowed(SC_MAXIMIZE, false, transparent, false));
        assert!(menu_item_allowed(SC_MAXIMIZE, false, transparent, true));
        // 已最大化时「还原」可用、「最大化」仍禁用
        assert!(menu_item_allowed(SC_RESTORE, true, transparent, true));
        assert!(!menu_item_allowed(SC_MAXIMIZE, true, transparent, true));
        assert!(!menu_item_allowed(SC_SIZE, false, transparent, true));
    }

    #[test]
    fn menu_command_is_forwarded_once_per_nested_loop_and_echo_is_suppressed() {
        // 非嵌套路径：JS maximize() 或系统直接发出，交给默认处理
        assert_eq!(
            menu_command_decision(false, false),
            MenuCommandDecision::PassThrough
        );
        assert_eq!(
            menu_command_decision(false, true),
            MenuCommandDecision::PassThrough
        );
        // 菜单循环内第一条命令转交 JS
        assert_eq!(
            menu_command_decision(true, false),
            MenuCommandDecision::Forward
        );
        // 同一轮嵌套内的后续命令是 JS 侧 maximize() 的回声，吞下避免空转循环
        assert_eq!(
            menu_command_decision(true, true),
            MenuCommandDecision::Suppress
        );
    }

    #[test]
    fn negative_screen_coordinates_pack_and_unpack() {
        let point = point_from_lparam(pack_client_point(-1920, 45));
        assert_eq!(point.x, -1920);
        assert_eq!(point.y, 45);
    }
}
