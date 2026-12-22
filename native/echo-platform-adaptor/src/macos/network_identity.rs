//! macOS 原生网络身份识别与定位权限管理：
//! - 默认路由出口：直接读取 `SystemConfiguration.framework` 的 `SCDynamicStore`
//!   （`State:/Network/Global/IPv4` 与 `State:/Network/Global/IPv6` 的 `PrimaryInterface`），
//!   不再拉起 `/sbin/route` 子进程；
//! - Wi-Fi MAC 与 SSID：直接调用 `CoreWLAN.framework` 的 `CWWiFiClient`，
//!   不再拉起 `/usr/sbin/networksetup` 子进程；
//! - 定位权限：通过 `CoreLocation.framework` 的 `CLLocationManager` 只读检查授权状态，
//!   仅在用户主动开启开关并确认请求时才触发系统授权弹窗。

use napi::{bindgen_prelude::AsyncTask, Env, Task};
use napi_derive::napi;
use objc2::rc::{autoreleasepool, Retained};
use objc2::runtime::{AnyClass, AnyObject, Bool};
use objc2::{msg_send, sel, MainThreadMarker};
use std::cell::RefCell;
use std::collections::HashSet;
use std::ffi::{c_char, c_int, c_void, CStr};

type CFAllocatorRef = *const c_void;
type CFTypeRef = *const c_void;
type CFStringRef = *const c_void;
type CFDictionaryRef = *const c_void;
type SCDynamicStoreRef = *const c_void;
type CFIndex = isize;
type CFTypeID = usize;

const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(cf: CFTypeRef);
    fn CFGetTypeID(cf: CFTypeRef) -> CFTypeID;
    fn CFDictionaryGetTypeID() -> CFTypeID;
    fn CFStringGetTypeID() -> CFTypeID;
    fn CFStringCreateWithBytes(
        alloc: CFAllocatorRef,
        bytes: *const u8,
        num_bytes: CFIndex,
        encoding: u32,
        is_external_representation: u8,
    ) -> CFStringRef;
    fn CFStringGetLength(the_string: CFStringRef) -> CFIndex;
    fn CFStringGetMaximumSizeForEncoding(length: CFIndex, encoding: u32) -> CFIndex;
    fn CFStringGetCString(
        the_string: CFStringRef,
        buffer: *mut c_char,
        buffer_size: CFIndex,
        encoding: u32,
    ) -> u8;
    fn CFDictionaryGetValue(the_dict: CFDictionaryRef, key: *const c_void) -> *const c_void;
}

#[link(name = "SystemConfiguration", kind = "framework")]
extern "C" {
    fn SCDynamicStoreCreate(
        allocator: CFAllocatorRef,
        name: CFStringRef,
        callout: *const c_void,
        context: *const c_void,
    ) -> SCDynamicStoreRef;
    fn SCDynamicStoreCopyValue(store: SCDynamicStoreRef, key: CFStringRef) -> CFTypeRef;
}

// 强引用系统框架导出符号，防止 Apple ld64 启用 dead-strip 时裁剪掉 Objective-C 类所在的 framework。
#[link(name = "CoreWLAN", kind = "framework")]
extern "C" {
    #[link_name = "OBJC_CLASS_$_CWWiFiClient"]
    static CW_WIFI_CLIENT_CLASS: c_void;
}

#[link(name = "CoreLocation", kind = "framework")]
extern "C" {
    static kCLLocationAccuracyBest: f64;
}

thread_local! {
    /// 持久保留主线程 CLLocationManager，避免请求定位授权后对象立即析构导致系统弹窗消失。
    static LOCATION_MANAGER: RefCell<Option<Retained<AnyObject>>> = const { RefCell::new(None) };
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MacNetworkIdentitySnapshot {
    pub mac: String,
    pub network_kind: String,
    pub network_id: String,
    pub connected: bool,
}

struct CfRef(CFTypeRef);

impl CfRef {
    fn new(ptr: CFTypeRef) -> Option<Self> {
        if ptr.is_null() {
            None
        } else {
            Some(Self(ptr))
        }
    }

    fn as_ptr(&self) -> CFTypeRef {
        self.0
    }
}

impl Drop for CfRef {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { CFRelease(self.0) };
        }
    }
}

fn create_cf_string(value: &str) -> Option<CfRef> {
    let raw = unsafe {
        CFStringCreateWithBytes(
            std::ptr::null(),
            value.as_ptr(),
            value.len() as CFIndex,
            K_CF_STRING_ENCODING_UTF8,
            0,
        )
    };
    CfRef::new(raw)
}

fn cf_string_to_rust(value: CFStringRef) -> Option<String> {
    if value.is_null() {
        return None;
    }
    unsafe {
        if CFGetTypeID(value) != CFStringGetTypeID() {
            return None;
        }
        let len = CFStringGetLength(value);
        let max_size = CFStringGetMaximumSizeForEncoding(len, K_CF_STRING_ENCODING_UTF8) + 1;
        if max_size <= 0 {
            return None;
        }
        let mut buffer = vec![0u8; max_size as usize];
        if CFStringGetCString(
            value,
            buffer.as_mut_ptr().cast::<c_char>(),
            max_size,
            K_CF_STRING_ENCODING_UTF8,
        ) == 0
        {
            return None;
        }
        CStr::from_ptr(buffer.as_ptr().cast::<c_char>())
            .to_str()
            .ok()
            .map(str::to_string)
    }
}

fn ns_string_to_rust(value: *mut AnyObject) -> Option<String> {
    if value.is_null() {
        return None;
    }
    unsafe {
        let utf8: *const c_char = msg_send![value, UTF8String];
        if utf8.is_null() {
            return None;
        }
        CStr::from_ptr(utf8).to_str().ok().map(str::to_string)
    }
}

fn is_valid_interface_name(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b':' | b'-'))
}

/// IPv4 与 IPv6 默认出口必须一致（或仅其一存在），不一致时保守放弃。
fn select_mac_default_interface(v4: Option<&str>, v6: Option<&str>) -> Option<String> {
    let mut interfaces = HashSet::new();
    for candidate in [v4, v6].into_iter().flatten() {
        let trimmed = candidate.trim();
        if is_valid_interface_name(trimmed) {
            interfaces.insert(trimmed.to_string());
        }
    }
    if interfaces.len() == 1 {
        interfaces.into_iter().next()
    } else {
        None
    }
}

fn read_primary_interface_for_key(store: SCDynamicStoreRef, state_key: &str) -> Option<String> {
    let key = create_cf_string(state_key)?;
    let value = CfRef::new(unsafe { SCDynamicStoreCopyValue(store, key.as_ptr()) })?;
    unsafe {
        if CFGetTypeID(value.as_ptr()) != CFDictionaryGetTypeID() {
            return None;
        }
        let field = create_cf_string("PrimaryInterface")?;
        let primary = CFDictionaryGetValue(value.as_ptr(), field.as_ptr());
        cf_string_to_rust(primary)
    }
}

fn read_mac_default_interface() -> Option<String> {
    let name = create_cf_string("EchoMusicNetworkIdentity")?;
    let store = CfRef::new(unsafe {
        SCDynamicStoreCreate(
            std::ptr::null(),
            name.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
        )
    })?;
    let v4 = read_primary_interface_for_key(store.as_ptr(), "State:/Network/Global/IPv4");
    let v6 = read_primary_interface_for_key(store.as_ptr(), "State:/Network/Global/IPv6");
    select_mac_default_interface(v4.as_deref(), v6.as_deref())
}

fn map_cl_authorization_status(services_enabled: bool, status: c_int) -> &'static str {
    if !services_enabled {
        return "disabled";
    }
    match status {
        0 => "not-determined",
        1 => "restricted",
        2 => "denied",
        3 | 4 => "authorized",
        _ => "denied",
    }
}

fn read_location_permission_status() -> &'static str {
    // 保留对 CoreLocation 符号的引用，保证 framework 已加载进进程。
    let _ = unsafe { std::ptr::read_volatile(&kCLLocationAccuracyBest) };
    autoreleasepool(|_| {
        let Some(cls) = AnyClass::get(c"CLLocationManager") else {
            return "unavailable";
        };
        let services_enabled: Bool = unsafe { msg_send![cls, locationServicesEnabled] };
        let status: c_int = unsafe { msg_send![cls, authorizationStatus] };
        map_cl_authorization_status(services_enabled.as_bool(), status)
    })
}

fn read_mac_wifi_snapshot_once() -> Option<MacNetworkIdentitySnapshot> {
    // 未获得定位权限时直接返回，既不触发任何权限弹窗，也避免无意义的 CoreWLAN 查询。
    if read_location_permission_status() != "authorized" {
        return None;
    }
    let iface_name = read_mac_default_interface()?;
    // 保留对 CoreWLAN 类符号的强引用，保证 framework 已链接加载。
    let _ = std::ptr::addr_of!(CW_WIFI_CLIENT_CLASS);
    autoreleasepool(|_| {
        let cls = AnyClass::get(c"CWWiFiClient")?;
        let client: *mut AnyObject = unsafe { msg_send![cls, sharedWiFiClient] };
        if client.is_null() {
            return None;
        }
        let cf_iface = create_cf_string(&iface_name)?;
        // CFStringRef 与 NSString* 在 macOS 上为 toll-free bridged。
        let iface: *mut AnyObject =
            unsafe { msg_send![client, interfaceWithName: cf_iface.as_ptr().cast::<AnyObject>()] };
        if iface.is_null() {
            return None;
        }
        let power_on: Bool = unsafe { msg_send![iface, powerOn] };
        if !power_on.as_bool() {
            return None;
        }
        let mac = ns_string_to_rust(unsafe { msg_send![iface, hardwareAddress] })?;
        let ssid = ns_string_to_rust(unsafe { msg_send![iface, ssid] })?;
        if mac.trim().is_empty() || ssid.trim().is_empty() {
            return None;
        }
        Some(MacNetworkIdentitySnapshot {
            mac,
            network_kind: "ssid".to_string(),
            network_id: ssid,
            connected: true,
        })
    })
}

/// 连续读取两次快照，拒绝在默认路由或 Wi-Fi 切换瞬间采到的混合结果。
fn read_stable_snapshot<F>(mut read_once: F) -> Option<MacNetworkIdentitySnapshot>
where
    F: FnMut() -> Option<MacNetworkIdentitySnapshot>,
{
    let first = read_once()?;
    let second = read_once()?;
    if first == second {
        Some(first)
    } else {
        None
    }
}

pub struct ReadMacNetworkIdentityTask;

#[napi]
impl Task for ReadMacNetworkIdentityTask {
    type Output = Option<MacNetworkIdentitySnapshot>;
    type JsValue = Option<MacNetworkIdentitySnapshot>;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        Ok(read_stable_snapshot(read_mac_wifi_snapshot_once))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

/// 异步读取当前 macOS 活动 Wi-Fi 出口的 MAC 与 SSID，绝不拉起子进程。
#[napi]
pub fn get_mac_network_identity() -> AsyncTask<ReadMacNetworkIdentityTask> {
    AsyncTask::new(ReadMacNetworkIdentityTask)
}

/// 只读检查 macOS 定位服务授权状态，不会触发系统授权弹窗。
#[napi]
pub fn get_mac_location_permission_status() -> String {
    read_location_permission_status().to_string()
}

/// 在用户主动请求时，于主线程触发 macOS 定位权限授权并将应用登记至「定位服务」列表。
#[napi]
pub fn request_mac_location_permission() -> String {
    let current = read_location_permission_status();
    if current != "not-determined" {
        return current.to_string();
    }
    // CLLocationManager 的授权请求必须在主线程发起；非主线程直接返回当前状态。
    if MainThreadMarker::new().is_none() {
        return current.to_string();
    }
    autoreleasepool(|_| {
        let Some(cls) = AnyClass::get(c"CLLocationManager") else {
            return "unavailable".to_string();
        };
        LOCATION_MANAGER.with(|slot| {
            let mut guard = slot.borrow_mut();
            if guard.is_none() {
                let alloc: *mut AnyObject = unsafe { msg_send![cls, alloc] };
                if !alloc.is_null() {
                    let raw: *mut AnyObject = unsafe { msg_send![alloc, init] };
                    *guard = unsafe { Retained::from_raw(raw) };
                }
            }
            if let Some(manager) = guard.as_ref() {
                let responds: Bool = unsafe {
                    msg_send![&**manager, respondsToSelector: sel!(requestWhenInUseAuthorization)]
                };
                if responds.as_bool() {
                    let _: () = unsafe { msg_send![&**manager, requestWhenInUseAuthorization] };
                } else {
                    let _: () = unsafe { msg_send![&**manager, startUpdatingLocation] };
                    let _: () = unsafe { msg_send![&**manager, stopUpdatingLocation] };
                }
            }
        });
        read_location_permission_status().to_string()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_unique_default_interface_and_rejects_mismatched_families() {
        assert_eq!(
            select_mac_default_interface(Some("en0"), Some("en0")),
            Some("en0".to_string())
        );
        assert_eq!(
            select_mac_default_interface(None, Some("en0")),
            Some("en0".to_string())
        );
        assert_eq!(select_mac_default_interface(Some("en0"), Some("en1")), None);
        assert_eq!(select_mac_default_interface(None, None), None);
        assert_eq!(select_mac_default_interface(Some("en0;rm"), None), None);
    }

    #[test]
    fn maps_core_location_authorization_statuses() {
        assert_eq!(map_cl_authorization_status(false, 3), "disabled");
        assert_eq!(map_cl_authorization_status(true, 0), "not-determined");
        assert_eq!(map_cl_authorization_status(true, 1), "restricted");
        assert_eq!(map_cl_authorization_status(true, 2), "denied");
        assert_eq!(map_cl_authorization_status(true, 3), "authorized");
        assert_eq!(map_cl_authorization_status(true, 4), "authorized");
    }

    #[test]
    fn stable_snapshot_rejects_wifi_switch_between_reads() {
        let mut calls = 0;
        let switching = read_stable_snapshot(|| {
            calls += 1;
            Some(MacNetworkIdentitySnapshot {
                mac: "02:11:22:33:44:55".to_string(),
                network_kind: "ssid".to_string(),
                network_id: if calls == 1 { "Home" } else { "Office" }.to_string(),
                connected: true,
            })
        });
        assert_eq!(switching, None);
        assert_eq!(calls, 2);
    }
}
