//! Windows 原生网络身份识别：直接调用 IP Helper API 与 Network List Manager COM 接口。
//!
//! 绝不启动 PowerShell/pwsh 子进程，也不读取受位置权限影响的 WLAN/netsh 文本；
//! 仅返回活动物理默认出口网卡 GUID 与 NLM 网络 GUID，连续读取两次一致才采信。

use napi::{bindgen_prelude::AsyncTask, Env, Task};
use napi_derive::napi;
use std::collections::HashSet;
use windows::{
    core::GUID,
    Win32::{
        Foundation::{NO_ERROR, RPC_E_CHANGED_MODE, VARIANT_TRUE},
        NetworkManagement::{
            IpHelper::{
                FreeMibTable, GetIfEntry2, GetIpForwardTable2, GetIpInterfaceEntry,
                IP_ADDRESS_PREFIX, MIB_IF_ROW2, MIB_IPFORWARD_TABLE2, MIB_IPINTERFACE_ROW,
            },
            Ndis::{IfOperStatusUp, MediaConnectStateConnected},
        },
        Networking::{
            NetworkListManager::{INetworkConnection, INetworkListManager, NetworkListManager},
            WinSock::{AF_INET, AF_INET6, AF_UNSPEC},
        },
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
        },
    },
};

const ZERO_GUID: &str = "00000000-0000-0000-0000-000000000000";
/// `MIB_IF_ROW2::InterfaceAndOperStatusFlags` bit 0：`HardwareInterface`。
const IF_FLAG_HARDWARE_INTERFACE: u8 = 0x01;

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WindowsNetworkIdentitySnapshot {
    pub adapter_id: String,
    pub network_kind: String,
    pub network_id: String,
    pub connected: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct DefaultRouteCandidate {
    interface_index: u32,
    metric: u64,
    hardware_interface: bool,
    adapter_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct NlmConnectionRecord {
    adapter_id: String,
    connection_connected: bool,
    network_connected: bool,
    network_id: String,
    network_name: String,
}

struct MibTableGuard(*mut MIB_IPFORWARD_TABLE2);

impl Drop for MibTableGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { FreeMibTable(self.0.cast()) };
        }
    }
}

struct ComInitGuard(bool);

impl ComInitGuard {
    fn enter() -> Option<Self> {
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if hr.is_ok() {
            Some(Self(true))
        } else if hr == RPC_E_CHANGED_MODE {
            // 线程已按 STA 初始化 COM：可直接复用，退出时不能调用 CoUninitialize。
            Some(Self(false))
        } else {
            None
        }
    }
}

impl Drop for ComInitGuard {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() };
        }
    }
}

fn format_guid(guid: &GUID) -> String {
    let d4 = guid.data4;
    format!(
        "{:08x}-{:04x}-{:04x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        guid.data1,
        guid.data2,
        guid.data3,
        d4[0],
        d4[1],
        d4[2],
        d4[3],
        d4[4],
        d4[5],
        d4[6],
        d4[7],
    )
}

fn is_valid_guid(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 || value.eq_ignore_ascii_case(ZERO_GUID) {
        return false;
    }
    for (idx, &ch) in bytes.iter().enumerate() {
        let expected_dash = matches!(idx, 8 | 13 | 18 | 23);
        if expected_dash {
            if ch != b'-' {
                return false;
            }
        } else if !ch.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

fn is_default_route(prefix: &IP_ADDRESS_PREFIX) -> bool {
    if prefix.PrefixLength != 0 {
        return false;
    }
    unsafe {
        let family = prefix.Prefix.si_family;
        if family == AF_INET {
            prefix.Prefix.Ipv4.sin_addr.S_un.S_addr == 0
        } else if family == AF_INET6 {
            prefix.Prefix.Ipv6.sin6_addr.u.Byte == [0u8; 16]
        } else {
            false
        }
    }
}

/// 纯逻辑筛选：选综合 metric 唯一的硬件默认出口，并在 NLM 中匹配唯一已连接网络 GUID。
fn select_windows_network_identity(
    candidates: &[DefaultRouteCandidate],
    connections: &[NlmConnectionRecord],
) -> Option<WindowsNetworkIdentitySnapshot> {
    let min_metric = candidates.iter().map(|item| item.metric).min()?;
    let best: Vec<&DefaultRouteCandidate> = candidates
        .iter()
        .filter(|item| item.metric == min_metric)
        .collect();
    let best_interfaces: HashSet<u32> = best.iter().map(|item| item.interface_index).collect();
    // 等价多出口无法确定真实出口，保守放弃。
    if best_interfaces.len() != 1 {
        return None;
    }
    let winner = best[0];
    // 不把 VPN / 虚拟网卡的默认路由归因到其他物理网卡。
    if !winner.hardware_interface || !is_valid_guid(&winner.adapter_id) {
        return None;
    }
    let adapter_id = winner.adapter_id.to_ascii_lowercase();

    let mut matched_network_ids = HashSet::new();
    let mut matched_network_names = HashSet::new();
    for connection in connections {
        if !connection.connection_connected || !connection.network_connected {
            continue;
        }
        if !connection.adapter_id.eq_ignore_ascii_case(&adapter_id) {
            continue;
        }
        if !is_valid_guid(&connection.network_id) || connection.network_name.trim().is_empty() {
            return None;
        }
        matched_network_ids.insert(connection.network_id.to_ascii_lowercase());
        matched_network_names.insert(connection.network_name.clone());
    }

    if matched_network_ids.len() != 1 || matched_network_names.len() != 1 {
        return None;
    }
    let network_id = matched_network_ids.into_iter().next()?;
    Some(WindowsNetworkIdentitySnapshot {
        adapter_id,
        network_kind: "guid".to_string(),
        network_id,
        connected: true,
    })
}

/// 连续读取两次快照，拒绝在路由或 Wi-Fi 切换期间产生的混合结果。
fn read_stable_snapshot<F>(mut read_once: F) -> Option<WindowsNetworkIdentitySnapshot>
where
    F: FnMut() -> Option<WindowsNetworkIdentitySnapshot>,
{
    let first = read_once()?;
    let second = read_once()?;
    if first == second {
        Some(first)
    } else {
        None
    }
}

fn read_default_route_candidates() -> Option<Vec<DefaultRouteCandidate>> {
    let mut raw_table: *mut MIB_IPFORWARD_TABLE2 = std::ptr::null_mut();
    let err = unsafe { GetIpForwardTable2(AF_UNSPEC, &mut raw_table) };
    if err != NO_ERROR || raw_table.is_null() {
        return None;
    }
    let _guard = MibTableGuard(raw_table);

    let count = unsafe { (*raw_table).NumEntries as usize };
    let rows = unsafe { std::slice::from_raw_parts((*raw_table).Table.as_ptr(), count) };

    let mut candidates = Vec::new();
    for route in rows {
        if !is_default_route(&route.DestinationPrefix) {
            continue;
        }
        let family = unsafe { route.DestinationPrefix.Prefix.si_family };

        let mut ip_iface = MIB_IPINTERFACE_ROW {
            Family: family,
            InterfaceLuid: route.InterfaceLuid,
            ..Default::default()
        };
        if unsafe { GetIpInterfaceEntry(&mut ip_iface) } != NO_ERROR {
            continue;
        }
        if !ip_iface.Connected {
            continue;
        }

        let mut if_row = MIB_IF_ROW2 {
            InterfaceLuid: route.InterfaceLuid,
            ..Default::default()
        };
        if unsafe { GetIfEntry2(&mut if_row) } != NO_ERROR {
            continue;
        }
        if if_row.OperStatus != IfOperStatusUp
            || if_row.MediaConnectState != MediaConnectStateConnected
        {
            continue;
        }

        let metric = u64::from(route.Metric).saturating_add(u64::from(ip_iface.Metric));
        let hardware_interface =
            (if_row.InterfaceAndOperStatusFlags._bitfield & IF_FLAG_HARDWARE_INTERFACE) != 0;
        candidates.push(DefaultRouteCandidate {
            interface_index: if_row.InterfaceIndex,
            metric,
            hardware_interface,
            adapter_id: format_guid(&if_row.InterfaceGuid),
        });
    }
    Some(candidates)
}

fn read_nlm_connections() -> Option<Vec<NlmConnectionRecord>> {
    let _com = ComInitGuard::enter()?;
    let manager: INetworkListManager =
        unsafe { CoCreateInstance(&NetworkListManager, None, CLSCTX_ALL) }.ok()?;
    let enum_conns = unsafe { manager.GetNetworkConnections() }.ok()?;

    let mut records = Vec::new();
    loop {
        let mut slot: [Option<INetworkConnection>; 1] = [None];
        let mut fetched = 0u32;
        if unsafe { enum_conns.Next(&mut slot, Some(&mut fetched)) }.is_err() {
            return None;
        }
        if fetched == 0 {
            break;
        }
        let Some(conn) = slot[0].take() else {
            break;
        };
        let adapter_guid = unsafe { conn.GetAdapterId() }.ok()?;
        let conn_connected = unsafe { conn.IsConnected() }.ok()? == VARIANT_TRUE;
        let network = unsafe { conn.GetNetwork() }.ok()?;
        let net_connected = unsafe { network.IsConnected() }.ok()? == VARIANT_TRUE;
        let network_guid = unsafe { network.GetNetworkId() }.ok()?;
        let network_name = unsafe { network.GetName() }.ok()?.to_string();
        records.push(NlmConnectionRecord {
            adapter_id: format_guid(&adapter_guid),
            connection_connected: conn_connected,
            network_connected: net_connected,
            network_id: format_guid(&network_guid),
            network_name,
        });
    }
    Some(records)
}

fn read_windows_network_identity_once() -> Option<WindowsNetworkIdentitySnapshot> {
    let candidates = read_default_route_candidates()?;
    let connections = read_nlm_connections()?;
    select_windows_network_identity(&candidates, &connections)
}

pub struct ReadWindowsNetworkIdentityTask;

#[napi]
impl Task for ReadWindowsNetworkIdentityTask {
    type Output = Option<WindowsNetworkIdentitySnapshot>;
    type JsValue = Option<WindowsNetworkIdentitySnapshot>;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        Ok(read_stable_snapshot(read_windows_network_identity_once))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

/// 异步读取当前 Windows 活动物理默认路由的网卡 GUID 与 NLM 网络 GUID。
#[napi]
pub fn get_windows_network_identity() -> AsyncTask<ReadWindowsNetworkIdentityTask> {
    AsyncTask::new(ReadWindowsNetworkIdentityTask)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ADAPTER_A: &str = "11111111-2222-3333-4444-555555555555";
    const ADAPTER_B: &str = "22222222-2222-3333-4444-555555555555";
    const NETWORK_A: &str = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const NETWORK_B: &str = "ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee";

    fn base_candidates() -> Vec<DefaultRouteCandidate> {
        vec![
            DefaultRouteCandidate {
                interface_index: 4,
                metric: 101,
                hardware_interface: true,
                adapter_id: ADAPTER_B.to_string(),
            },
            DefaultRouteCandidate {
                interface_index: 7,
                metric: 15,
                hardware_interface: true,
                adapter_id: ADAPTER_A.to_uppercase(),
            },
        ]
    }

    fn base_connections() -> Vec<NlmConnectionRecord> {
        vec![NlmConnectionRecord {
            adapter_id: ADAPTER_A.to_string(),
            connection_connected: true,
            network_connected: true,
            network_id: NETWORK_A.to_uppercase(),
            network_name: "Current Wi-Fi".to_string(),
        }]
    }

    #[test]
    fn selects_lowest_metric_hardware_interface_and_normalizes_guid() {
        let snapshot =
            select_windows_network_identity(&base_candidates(), &base_connections()).unwrap();
        assert_eq!(
            snapshot,
            WindowsNetworkIdentitySnapshot {
                adapter_id: ADAPTER_A.to_string(),
                network_kind: "guid".to_string(),
                network_id: NETWORK_A.to_string(),
                connected: true,
            }
        );
    }

    #[test]
    fn rejects_virtual_adapter_tie_metric_and_ambiguous_or_disconnected_nlm() {
        // 非硬件网卡（VPN / 虚拟适配器）
        let mut virtual_winner = base_candidates();
        virtual_winner[1].hardware_interface = false;
        assert_eq!(
            select_windows_network_identity(&virtual_winner, &base_connections()),
            None
        );

        // 等 metric 多出口
        let mut tied = base_candidates();
        tied[0].metric = 15;
        assert_eq!(
            select_windows_network_identity(&tied, &base_connections()),
            None
        );

        // 同接口的 IPv4 + IPv6 等 metric 允许通过
        let same_iface_dual_stack = vec![
            DefaultRouteCandidate {
                interface_index: 7,
                metric: 15,
                hardware_interface: true,
                adapter_id: ADAPTER_A.to_string(),
            },
            DefaultRouteCandidate {
                interface_index: 7,
                metric: 15,
                hardware_interface: true,
                adapter_id: ADAPTER_A.to_string(),
            },
        ];
        assert!(select_windows_network_identity(&same_iface_dual_stack, &base_connections()).is_some());

        // NLM 断开或无匹配连接
        let mut disconnected = base_connections();
        disconnected[0].network_connected = false;
        assert_eq!(
            select_windows_network_identity(&base_candidates(), &disconnected),
            None
        );

        // 同网卡存在多个已连接不同网络
        let mut multi_network = base_connections();
        multi_network.push(NlmConnectionRecord {
            adapter_id: ADAPTER_A.to_string(),
            connection_connected: true,
            network_connected: true,
            network_id: NETWORK_B.to_string(),
            network_name: "Other Wi-Fi".to_string(),
        });
        assert_eq!(
            select_windows_network_identity(&base_candidates(), &multi_network),
            None
        );

        // 全零 GUID 无效
        let mut zero_net = base_connections();
        zero_net[0].network_id = ZERO_GUID.to_string();
        assert_eq!(
            select_windows_network_identity(&base_candidates(), &zero_net),
            None
        );
    }

    #[test]
    fn stable_snapshot_rejects_network_switch_between_reads() {
        let mut calls = 0;
        let unstable = read_stable_snapshot(|| {
            calls += 1;
            Some(WindowsNetworkIdentitySnapshot {
                adapter_id: ADAPTER_A.to_string(),
                network_kind: "guid".to_string(),
                network_id: if calls == 1 { NETWORK_A } else { NETWORK_B }.to_string(),
                connected: true,
            })
        });
        assert_eq!(unstable, None);
        assert_eq!(calls, 2);

        let stable = read_stable_snapshot(|| {
            Some(WindowsNetworkIdentitySnapshot {
                adapter_id: ADAPTER_A.to_string(),
                network_kind: "guid".to_string(),
                network_id: NETWORK_A.to_string(),
                connected: true,
            })
        });
        assert!(stable.is_some());
    }

    #[test]
    fn real_windows_native_query_executes_without_panic_and_fast() {
        let start = std::time::Instant::now();
        let snapshot = read_stable_snapshot(read_windows_network_identity_once);
        let elapsed = start.elapsed();
        if let Some(value) = snapshot {
            assert!(is_valid_guid(&value.adapter_id));
            assert!(is_valid_guid(&value.network_id));
            assert_eq!(value.network_kind, "guid");
            assert!(value.connected);
        }
        // 原生 Win32 + COM 查询不应像脚本那样耗时数秒
        assert!(
            elapsed.as_secs() < 2,
            "native Windows network identity query took too long: {elapsed:?}"
        );
    }
}
