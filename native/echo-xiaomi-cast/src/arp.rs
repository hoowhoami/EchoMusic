//! 本机 ARP 邻居表读取：用于判断音箱物理 MAC 是否出现在当前局域网二层邻居中。
//!
//! 不使用 shell / arp 命令行子进程：Windows 走原生 IP Helper `GetIpNetTable2`，
//! Linux 读 `/proc/net/arp`，macOS 走 `sysctl(NET_RT_FLAGS, RTF_LLINFO)` 路由表。
//! 上层会先发送一轮局域网 SSDP M-SEARCH 触发邻居回包（回包会刷新对应 IP 的 ARP 缓存），再查本表。

#![allow(unsafe_code)]

use napi_derive::napi;

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ArpEntry {
    pub ip: String,
    pub mac: String,
}

/// MAC 是否不可用于识别设备：全零（未解析）或全广播 `FF:FF:FF:FF:FF:FF`。
#[cfg(any(target_os = "windows", target_os = "macos", test))]
fn is_invalid_mac(bytes: &[u8]) -> bool {
    bytes.len() == 6
        && (bytes.iter().all(|byte| *byte == 0) || bytes.iter().all(|byte| *byte == 0xFF))
}

#[cfg(any(target_os = "linux", test))]
fn is_invalid_mac_str(mac: &str) -> bool {
    mac.eq_ignore_ascii_case("00:00:00:00:00:00") || mac.eq_ignore_ascii_case("FF:FF:FF:FF:FF:FF")
}

/// IPv4 是否可用于设备定位：排除 `0.0.0.0` 与环回地址 `127.0.0.0/8`。
#[cfg(any(target_os = "windows", target_os = "macos", test))]
fn is_usable_ipv4(octets: [u8; 4]) -> bool {
    octets != [0, 0, 0, 0] && octets[0] != 127
}

#[cfg(any(target_os = "windows", target_os = "macos", test))]
fn format_mac(bytes: &[u8; 6]) -> String {
    format!(
        "{:02X}:{:02X}:{:02X}:{:02X}:{:02X}:{:02X}",
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]
    )
}

#[cfg(target_os = "windows")]
fn is_usable_neighbor_state(state: windows::Win32::Networking::WinSock::NL_NEIGHBOR_STATE) -> bool {
    use windows::Win32::Networking::WinSock::{NlnsIncomplete, NlnsUnreachable};
    state != NlnsIncomplete && state != NlnsUnreachable
}

#[cfg(target_os = "windows")]
pub fn read_arp_entries() -> Vec<ArpEntry> {
    use windows::Win32::Foundation::NO_ERROR;
    use windows::Win32::NetworkManagement::IpHelper::{
        FreeMibTable, GetIpNetTable2, MIB_IPNET_TABLE2,
    };
    use windows::Win32::Networking::WinSock::{ADDRESS_FAMILY, AF_INET};

    struct MibTableGuard(*mut MIB_IPNET_TABLE2);
    impl Drop for MibTableGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { FreeMibTable(self.0 as *const std::ffi::c_void) };
            }
        }
    }

    let mut raw_table: *mut MIB_IPNET_TABLE2 = std::ptr::null_mut();
    let err = unsafe { GetIpNetTable2(AF_INET as ADDRESS_FAMILY, &mut raw_table) };
    if err != NO_ERROR || raw_table.is_null() {
        return Vec::new();
    }
    let _guard = MibTableGuard(raw_table);

    let count = unsafe { (*raw_table).NumEntries as usize };
    let rows = unsafe { std::slice::from_raw_parts((*raw_table).Table.as_ptr(), count) };
    let mut out = Vec::new();
    for row in rows {
        // 未完成解析或不可达的邻居项不能作为设备在线证据。
        if !is_usable_neighbor_state(row.State) {
            continue;
        }
        let len = (row.PhysicalAddressLength as usize).min(row.PhysicalAddress.len());
        if len != 6 {
            continue;
        }
        let mut b = [0u8; 6];
        b.copy_from_slice(&row.PhysicalAddress[..6]);
        if is_invalid_mac(&b) {
            continue;
        }
        let family = unsafe { row.Address.si_family };
        if family != AF_INET {
            continue;
        }
        let addr_u32 = unsafe { row.Address.Ipv4.sin_addr.S_un.S_addr };
        let octets = addr_u32.to_ne_bytes();
        if !is_usable_ipv4(octets) {
            continue;
        }
        out.push(ArpEntry {
            ip: format!("{}.{}.{}.{}", octets[0], octets[1], octets[2], octets[3]),
            mac: format_mac(&b),
        });
    }
    out
}

#[cfg(target_os = "linux")]
pub fn read_arp_entries() -> Vec<ArpEntry> {
    match std::fs::read_to_string("/proc/net/arp") {
        Ok(text) => parse_proc_net_arp(&text),
        Err(_) => Vec::new(),
    }
}

/// `/proc/net/arp` 的 `ATF_COM` 标志位：只有该位置位才表示邻居项解析完成。
#[cfg(any(target_os = "linux", test))]
const ATF_COM: u32 = 0x2;

#[cfg(any(target_os = "linux", test))]
fn parse_proc_net_arp(text: &str) -> Vec<ArpEntry> {
    let mut out = Vec::new();
    for line in text.lines().skip(1) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        // 格式：IP address HW type Flags HW address Mask Device
        if cols.len() < 4 {
            continue;
        }
        let flags_text = cols[2]
            .strip_prefix("0x")
            .or_else(|| cols[2].strip_prefix("0X"))
            .unwrap_or(cols[2]);
        let Ok(flags) = u32::from_str_radix(flags_text, 16) else {
            continue;
        };
        if flags & ATF_COM == 0 {
            continue;
        }
        let mac = cols[3].to_uppercase();
        if is_invalid_mac_str(&mac) {
            continue;
        }
        if cols[0].starts_with("127.") || cols[0] == "0.0.0.0" {
            continue;
        }
        out.push(ArpEntry {
            ip: cols[0].to_string(),
            mac,
        });
    }
    out
}

#[cfg(target_os = "macos")]
pub fn read_arp_entries() -> Vec<ArpEntry> {
    macos_arp::read()
}

#[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
pub fn read_arp_entries() -> Vec<ArpEntry> {
    Vec::new()
}

/// macOS 原生 `sysctl(NET_RT_FLAGS, RTF_LLINFO)` ARP 路由表读取（等价原生 arp -an，不起子进程）。
#[cfg(target_os = "macos")]
mod macos_arp {
    use super::{
        parse_darwin_arp_buffer, ArpEntry, DARWIN_AF_INET, DARWIN_AF_LINK, DARWIN_RTA_DST_BIT,
        DARWIN_RTA_GATEWAY_BIT, DARWIN_RTF_LLINFO, DARWIN_RTM_GET,
    };

    // 编译期锚定 XNU ABI：libc 的 rt_msghdr 必须为 92 字节，且纯字节解析常量与 libc 一致。
    const _: () = assert!(core::mem::size_of::<libc::rt_msghdr>() == 92);
    const _: () = assert!(DARWIN_RTM_GET as libc::c_int == libc::RTM_GET);
    const _: () = assert!(DARWIN_RTF_LLINFO == libc::RTF_LLINFO);
    const _: () = assert!(DARWIN_AF_INET as libc::c_int == libc::AF_INET);
    const _: () = assert!(DARWIN_AF_LINK as libc::c_int == libc::AF_LINK);
    const _: () = assert!(1u32 << DARWIN_RTA_DST_BIT as libc::c_int == libc::RTA_DST as u32);
    const _: () =
        assert!(1u32 << DARWIN_RTA_GATEWAY_BIT as libc::c_int == libc::RTA_GATEWAY as u32);

    pub fn read() -> Vec<ArpEntry> {
        let mut mib: [libc::c_int; 6] = [
            libc::CTL_NET,
            libc::PF_ROUTE,
            0,
            libc::AF_INET,
            libc::NET_RT_FLAGS,
            libc::RTF_LLINFO,
        ];
        let mut size: libc::size_t = 0;
        let probe_rc = unsafe {
            libc::sysctl(
                mib.as_mut_ptr(),
                mib.len() as libc::c_uint,
                std::ptr::null_mut(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        if probe_rc != 0 || size == 0 {
            return Vec::new();
        }

        // 两次读取之间 ARP 表可能增长（ENOMEM），按内核回报的新长度扩容重试（上限 16MB 防御）。
        for _ in 0..4 {
            if size > 16 * 1024 * 1024 {
                break;
            }
            let mut buf = vec![0u8; size];
            let mut len = size;
            let rc = unsafe {
                libc::sysctl(
                    mib.as_mut_ptr(),
                    mib.len() as libc::c_uint,
                    buf.as_mut_ptr().cast::<libc::c_void>(),
                    &mut len,
                    std::ptr::null_mut(),
                    0,
                )
            };
            if rc == 0 {
                buf.truncate(len.min(buf.len()));
                return parse_darwin_arp_buffer(&buf);
            }
            let errno = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
            if errno != libc::ENOMEM {
                break;
            }
            size = size.saturating_mul(2).max(len);
        }
        Vec::new()
    }
}

// XNU 路由消息 ABI：
// - `struct rt_msghdr` 在 64 位 Darwin 上为 92 字节（rtm_inits 与 rt_metrics 均为 32 位字段）；
// - rtm_type/rtm_flags/rtm_addrs 分别位于 3/8/12；
// - 消息体按 rtm_addrs 位图顺序依次排列 sockaddr，每个 sockaddr 按 4 字节 ROUNDUP 步进。
#[cfg(any(target_os = "macos", test))]
const DARWIN_RT_MSGHDR_LEN: usize = 92;
#[cfg(any(target_os = "macos", test))]
const DARWIN_ROUTE_ADDR_ALIGN: usize = 4;
#[cfg(any(target_os = "macos", test))]
const DARWIN_RTM_GET: u8 = 0x04;
#[cfg(any(target_os = "macos", test))]
const DARWIN_RTF_LLINFO: i32 = 0x400;
#[cfg(any(target_os = "macos", test))]
const DARWIN_AF_INET: u8 = 2;
#[cfg(any(target_os = "macos", test))]
const DARWIN_AF_LINK: u8 = 18;
#[cfg(any(target_os = "macos", test))]
const DARWIN_RTA_DST_BIT: u32 = 0; // RTA_DST = 0x1
#[cfg(any(target_os = "macos", test))]
const DARWIN_RTA_GATEWAY_BIT: u32 = 1; // RTA_GATEWAY = 0x2

#[cfg(any(target_os = "macos", test))]
fn round_up_route(len: usize, align: usize) -> usize {
    if align == 0 {
        return len;
    }
    let rem = len % align;
    if rem == 0 {
        len
    } else {
        len + (align - rem)
    }
}

/// 解析 macOS sysctl `RTM_GET` 消息流：`rt_msghdr` + 按 `rtm_addrs` 位图排列的 sockaddr。
/// 纯字节切片读取，不依赖宿主结构体布局，便于在非 macOS 平台做确定性单测。
#[cfg(any(target_os = "macos", test))]
fn parse_darwin_arp_buffer(buf: &[u8]) -> Vec<ArpEntry> {
    parse_darwin_arp_buffer_with(buf, DARWIN_RT_MSGHDR_LEN, DARWIN_ROUTE_ADDR_ALIGN)
}

#[cfg(any(target_os = "macos", test))]
fn parse_darwin_arp_buffer_with(buf: &[u8], header_len: usize, addr_align: usize) -> Vec<ArpEntry> {
    if header_len < 16 || addr_align == 0 {
        return Vec::new();
    }
    let mut offset = 0usize;
    let mut out = Vec::new();

    while offset + header_len <= buf.len() {
        let rest = &buf[offset..];
        let msglen = u16::from_ne_bytes([rest[0], rest[1]]) as usize;
        if msglen < header_len || msglen > rest.len() {
            break;
        }
        let message = &rest[..msglen];
        let rtm_type = message[3];
        let flags = i32::from_ne_bytes(message[8..12].try_into().expect("header bounds checked"));
        let addrs = i32::from_ne_bytes(message[12..16].try_into().expect("header bounds checked"));
        if rtm_type == DARWIN_RTM_GET && (flags & DARWIN_RTF_LLINFO) != 0 {
            if let Some(entry) = parse_darwin_arp_message(message, header_len, addr_align, addrs) {
                out.push(entry);
            }
        }
        offset += msglen;
    }
    out
}

#[cfg(any(target_os = "macos", test))]
fn parse_darwin_arp_message(
    message: &[u8],
    header_len: usize,
    addr_align: usize,
    addrs: i32,
) -> Option<ArpEntry> {
    let mut bitmap = addrs as u32;
    let mut cursor = header_len;
    let mut ip: Option<[u8; 4]> = None;
    let mut mac: Option<[u8; 6]> = None;

    // 按 rtm_addrs 位图从低到高依次步进，不再假设 gateway 固定在 sockaddr_in 之后。
    while bitmap != 0 {
        let bit = bitmap.trailing_zeros();
        bitmap &= bitmap - 1;
        if cursor >= message.len() {
            return None;
        }
        let sa_len = message[cursor] as usize;
        // XNU NEXT_SA：sa_len 为 0 时按 sizeof(u_int) 步进，其余按 4 字节 ROUNDUP。
        let raw_stride = if sa_len == 0 { addr_align } else { sa_len };
        let stride = round_up_route(raw_stride, addr_align);
        if stride == 0 || cursor.checked_add(stride)? > message.len() {
            return None;
        }
        let sa = &message[cursor..cursor + sa_len.min(stride)];
        match bit {
            DARWIN_RTA_DST_BIT => {
                if let Some(octets) = parse_darwin_sockaddr_in_ip(sa) {
                    ip = Some(octets);
                }
            }
            DARWIN_RTA_GATEWAY_BIT => {
                if let Some(octets) = parse_darwin_sockaddr_dl_mac(sa) {
                    mac = Some(octets);
                }
            }
            _ => {}
        }
        cursor += stride;
    }

    let ip = ip?;
    let mac = mac?;
    if !is_usable_ipv4(ip) || is_invalid_mac(&mac) {
        return None;
    }
    Some(ArpEntry {
        ip: format!("{}.{}.{}.{}", ip[0], ip[1], ip[2], ip[3]),
        mac: format_mac(&mac),
    })
}

/// `sockaddr_in`：sin_len(0)、sin_family(1)、sin_port(2..4)、sin_addr(4..8)。
#[cfg(any(target_os = "macos", test))]
fn parse_darwin_sockaddr_in_ip(sa: &[u8]) -> Option<[u8; 4]> {
    if sa.len() < 16 || sa[1] != DARWIN_AF_INET {
        return None;
    }
    Some([sa[4], sa[5], sa[6], sa[7]])
}

/// `sockaddr_dl`：sdl_len(0)、sdl_family(1)、sdl_index(2..4)、sdl_type(4)、
/// sdl_nlen(5)、sdl_alen(6)、sdl_slen(7)、sdl_data(8..)。
#[cfg(any(target_os = "macos", test))]
fn parse_darwin_sockaddr_dl_mac(sa: &[u8]) -> Option<[u8; 6]> {
    if sa.len() < 8 || sa[1] != DARWIN_AF_LINK {
        return None;
    }
    // sdl_type 位于 offset 4；不按接口类型过滤（不同链路类型的 MAC 长度均由 alen 表达）。
    let _sdl_type = sa[4];
    let nlen = sa[5] as usize;
    let alen = sa[6] as usize;
    if alen != 6 {
        return None;
    }
    let mac_start = 8usize.checked_add(nlen)?;
    let mac_end = mac_start.checked_add(alen)?;
    if mac_end > sa.len() {
        return None;
    }
    let mut mac = [0u8; 6];
    mac.copy_from_slice(&sa[mac_start..mac_end]);
    Some(mac)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arp_reader_runs_without_panic() {
        let entries = read_arp_entries();
        for entry in entries {
            assert!(!entry.ip.is_empty());
            assert!(!entry.mac.is_empty());
        }
    }

    #[test]
    fn shared_filters_reject_zero_broadcast_mac_and_loopback_ip() {
        assert!(is_invalid_mac(&[0, 0, 0, 0, 0, 0]));
        assert!(is_invalid_mac(&[0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]));
        assert!(!is_invalid_mac(&[0xA4, 0x39, 0xB3, 0x37, 0x9E, 0xAB]));
        assert!(!is_invalid_mac(&[0, 0, 0, 0, 0]));

        assert!(is_invalid_mac_str("00:00:00:00:00:00"));
        assert!(is_invalid_mac_str("ff:ff:ff:ff:ff:ff"));
        assert!(!is_invalid_mac_str("A4:39:B3:37:9E:AB"));

        assert!(!is_usable_ipv4([0, 0, 0, 0]));
        assert!(!is_usable_ipv4([127, 0, 0, 1]));
        assert!(is_usable_ipv4([192, 168, 1, 50]));
    }

    #[cfg(all(test, target_os = "windows"))]
    #[test]
    fn windows_filters_incomplete_and_unreachable_neighbor_states() {
        use windows::Win32::Networking::WinSock::{
            NlnsDelay, NlnsIncomplete, NlnsPermanent, NlnsProbe, NlnsReachable, NlnsStale,
            NlnsUnreachable,
        };
        assert!(!is_usable_neighbor_state(NlnsIncomplete));
        assert!(!is_usable_neighbor_state(NlnsUnreachable));
        for state in [
            NlnsProbe,
            NlnsDelay,
            NlnsStale,
            NlnsPermanent,
            NlnsReachable,
        ] {
            assert!(is_usable_neighbor_state(state));
        }
    }

    #[test]
    fn linux_proc_arp_parser_requires_atf_com_and_filters_bad_entries() {
        let text = "\
IP address       HW type     Flags       HW address            Mask     Device
192.168.1.50     0x1         0x2         a4:39:b3:37:9e:ab     *        eth0
192.168.1.51     0x1         0x0         11:22:33:44:55:66     *        eth0
192.168.1.52     0x1         0x4         11:22:33:44:55:67     *        eth0
192.168.1.53     0x1         0x6         11:22:33:44:55:68     *        eth0
192.168.1.54     0x1         0x2         ff:ff:ff:ff:ff:ff     *        eth0
192.168.1.55     0x1         0x2         00:00:00:00:00:00     *        eth0
127.0.0.1        0x1         0x2         aa:bb:cc:dd:ee:ff     *        lo
0.0.0.0          0x1         0x2         aa:bb:cc:dd:ee:fe     *        eth0
192.168.1.56     0x1         nothex      11:22:33:44:55:69     *        eth0
malformed line
";
        let entries = parse_proc_net_arp(text);
        assert_eq!(
            entries,
            vec![
                ArpEntry {
                    ip: "192.168.1.50".to_string(),
                    mac: "A4:39:B3:37:9E:AB".to_string(),
                },
                ArpEntry {
                    ip: "192.168.1.53".to_string(),
                    mac: "11:22:33:44:55:68".to_string(),
                },
            ]
        );
    }

    // 独立于被测常量的 XNU 92 字节头布局夹具：偏移按 XNU <net/route.h>/<net/if_dl.h> 硬编码。
    const TEST_XNU_RT_MSGHDR_LEN: usize = 92;

    fn test_round_up_4(len: usize) -> usize {
        (len + 3) & !3
    }

    fn build_darwin_sockaddr_in(ip: [u8; 4]) -> Vec<u8> {
        let mut sa = vec![0u8; 16];
        sa[0] = 16;
        sa[1] = 2; // AF_INET
        sa[4..8].copy_from_slice(&ip);
        sa
    }

    fn build_darwin_sockaddr_dl(if_name: &[u8], mac: [u8; 6], sdl_type: u8) -> Vec<u8> {
        let nlen = if_name.len();
        let sdl_len = 8 + nlen + 6;
        let mut sa = vec![0u8; sdl_len];
        sa[0] = sdl_len as u8;
        sa[1] = 18; // AF_LINK
        sa[2..4].copy_from_slice(&5u16.to_ne_bytes()); // sdl_index
        sa[4] = sdl_type; // sdl_type：真实偏移 4，不能省略
        sa[5] = nlen as u8;
        sa[6] = 6; // alen
        sa[7] = 0; // slen
        sa[8..8 + nlen].copy_from_slice(if_name);
        sa[8 + nlen..8 + nlen + 6].copy_from_slice(&mac);
        sa
    }

    fn build_xnu_route_message(
        rtm_type: u8,
        flags: i32,
        addrs: i32,
        addresses: &[Vec<u8>],
    ) -> Vec<u8> {
        let mut body_len = 0usize;
        for sa in addresses {
            body_len += test_round_up_4(sa.len());
        }
        let msglen = TEST_XNU_RT_MSGHDR_LEN + body_len;
        let mut msg = vec![0u8; msglen];
        msg[0..2].copy_from_slice(&(msglen as u16).to_ne_bytes());
        msg[2] = 5; // RTM_VERSION
        msg[3] = rtm_type;
        msg[4..6].copy_from_slice(&1u16.to_ne_bytes()); // rtm_index
        msg[8..12].copy_from_slice(&flags.to_ne_bytes());
        msg[12..16].copy_from_slice(&addrs.to_ne_bytes());
        let mut cursor = TEST_XNU_RT_MSGHDR_LEN;
        for sa in addresses {
            msg[cursor..cursor + sa.len()].copy_from_slice(sa);
            cursor += test_round_up_4(sa.len());
        }
        msg
    }

    #[test]
    fn darwin_arp_parser_accepts_fixed_xnu_layout_sample() {
        // 固定十六进制样本（128 字节）：
        // - 0..92：rt_msghdr，msglen=128、version=5、type=RTM_GET(0x04)、flags=0x401、addrs=RTA_DST|RTA_GATEWAY(0x3)
        // - 92..108：sockaddr_in，sin_len=16、sin_family=AF_INET(2)、sin_addr=192.168.1.50
        // - 108..128：sockaddr_dl（18 字节内容 + 2 字节 4 字节对齐填充），sdl_type=6 位于 offset 4，
        //   sdl_nlen=4、sdl_alen=6、sdl_data="en0\0"、MAC=A4:39:B3:37:9E:AB
        let hex = concat!(
            "80000504010000000104000003000000",
            "00000000000000000000000000000000",
            "00000000000000000000000000000000",
            "00000000000000000000000000000000",
            "00000000000000000000000000000000",
            "00000000000000000000000010020000",
            "c0a80132000000000000000012120500",
            "06040600656e3000a439b3379eab0000",
        );
        let buf: Vec<u8> = (0..hex.len() / 2)
            .map(|i| u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).expect("有效十六进制样本"))
            .collect();
        assert_eq!(buf.len(), 128);
        assert_eq!(&buf[0..2], &128u16.to_ne_bytes());

        let entries = parse_darwin_arp_buffer(&buf);
        assert_eq!(
            entries,
            vec![ArpEntry {
                ip: "192.168.1.50".to_string(),
                mac: "A4:39:B3:37:9E:AB".to_string(),
            }]
        );
    }

    #[test]
    fn darwin_arp_parser_steps_by_addrs_bitmap_with_4byte_rounding() {
        // bit0|bit1|bit2 = RTA_DST | RTA_GATEWAY | RTA_NETMASK；gateway 的 sdl_len=17（"en1" nlen=3），
        // 按 4 字节 ROUNDUP 占 20 字节而不是旧实现的 24 字节。
        let msg = build_xnu_route_message(
            0x04,
            0x401,
            0x1 | 0x2 | 0x4,
            &[
                build_darwin_sockaddr_in([192, 168, 31, 9]),
                build_darwin_sockaddr_dl(b"en1", [0x50, 0xD2, 0xF5, 0xA9, 0xC8, 0xA3], 6),
                build_darwin_sockaddr_in([255, 255, 255, 0]),
            ],
        );
        assert_eq!(msg.len(), 92 + 16 + 20 + 16);
        let entries = parse_darwin_arp_buffer_with(&msg, TEST_XNU_RT_MSGHDR_LEN, 4);
        assert_eq!(
            entries,
            vec![ArpEntry {
                ip: "192.168.31.9".to_string(),
                mac: "50:D2:F5:A9:C8:A3".to_string(),
            }]
        );
    }

    #[test]
    fn darwin_arp_parser_skips_non_llinfo_non_arp_and_invalid_entries() {
        let good = build_xnu_route_message(
            0x04,
            0x401,
            0x3,
            &[
                build_darwin_sockaddr_in([192, 168, 1, 50]),
                build_darwin_sockaddr_dl(b"en0\0", [0xA4, 0x39, 0xB3, 0x37, 0x9E, 0xAB], 6),
            ],
        );
        // 非 RTF_LLINFO 普通路由项应跳过。
        let non_llinfo = build_xnu_route_message(
            0x04,
            0x1,
            0x3,
            &[
                build_darwin_sockaddr_in([192, 168, 1, 51]),
                build_darwin_sockaddr_dl(b"en0\0", [0x11, 0x22, 0x33, 0x44, 0x55, 0x66], 6),
            ],
        );
        // 非 RTM_GET 消息应跳过。
        let non_arp_type = build_xnu_route_message(
            0x01,
            0x401,
            0x3,
            &[
                build_darwin_sockaddr_in([192, 168, 1, 52]),
                build_darwin_sockaddr_dl(b"en0\0", [0x11, 0x22, 0x33, 0x44, 0x55, 0x67], 6),
            ],
        );
        // 位图缺少 RTA_GATEWAY：即使第二个 sockaddr 恰好是带 MAC 的 sockaddr_dl 也必须跳过。
        let missing_gateway_bit = build_xnu_route_message(
            0x04,
            0x401,
            0x1 | 0x4,
            &[
                build_darwin_sockaddr_in([192, 168, 1, 53]),
                build_darwin_sockaddr_dl(b"en0\0", [0x11, 0x22, 0x33, 0x44, 0x55, 0x68], 6),
            ],
        );
        // gateway 家族不是 AF_LINK 时应跳过。
        let wrong_gateway_family = build_xnu_route_message(
            0x04,
            0x401,
            0x3,
            &[
                build_darwin_sockaddr_in([192, 168, 1, 54]),
                build_darwin_sockaddr_in([192, 168, 1, 55]),
            ],
        );
        // 广播 MAC、全零 MAC、环回 IP 都应跳过。
        let broadcast_mac = build_xnu_route_message(
            0x04,
            0x401,
            0x3,
            &[
                build_darwin_sockaddr_in([192, 168, 1, 56]),
                build_darwin_sockaddr_dl(b"en0\0", [0xFF; 6], 6),
            ],
        );
        let zero_mac = build_xnu_route_message(
            0x04,
            0x401,
            0x3,
            &[
                build_darwin_sockaddr_in([192, 168, 1, 57]),
                build_darwin_sockaddr_dl(b"en0\0", [0; 6], 6),
            ],
        );
        let loopback_ip = build_xnu_route_message(
            0x04,
            0x401,
            0x3,
            &[
                build_darwin_sockaddr_in([127, 0, 0, 1]),
                build_darwin_sockaddr_dl(b"lo0\0", [0xAA, 0xBB, 0xCC, 0xDD, 0xEE, 0xFF], 6),
            ],
        );

        let mut buf = Vec::new();
        for msg in [
            &good,
            &non_llinfo,
            &non_arp_type,
            &missing_gateway_bit,
            &wrong_gateway_family,
            &broadcast_mac,
            &zero_mac,
            &loopback_ip,
        ] {
            buf.extend_from_slice(msg);
        }
        // 附加一段残缺尾部消息（声明的 msglen 超出缓冲），解析器必须安全停止并保留前面结果。
        buf.extend_from_slice(&[0xFF, 0xFF, 0x04, 0x00]);

        let entries = parse_darwin_arp_buffer(&buf);
        assert_eq!(
            entries,
            vec![ArpEntry {
                ip: "192.168.1.50".to_string(),
                mac: "A4:39:B3:37:9E:AB".to_string(),
            }]
        );
    }

    #[test]
    fn darwin_arp_parser_rejects_malformed_message_and_handles_short_inputs() {
        assert!(parse_darwin_arp_buffer(&[]).is_empty());
        assert!(parse_darwin_arp_buffer(&[0u8; 40]).is_empty());

        let mut truncated = build_xnu_route_message(
            0x04,
            0x401,
            0x3,
            &[
                build_darwin_sockaddr_in([192, 168, 1, 50]),
                build_darwin_sockaddr_dl(b"en0\0", [0xA4, 0x39, 0xB3, 0x37, 0x9E, 0xAB], 6),
            ],
        );
        // 声明长度大于实际缓冲：整条消息应安全丢弃。
        let len = truncated.len() as u16;
        truncated[0..2].copy_from_slice(&(len + 4).to_ne_bytes());
        assert!(parse_darwin_arp_buffer(&truncated).is_empty());

        // rtm_addrs 声明存在地址但消息体没有对应字节：丢弃。
        let mut missing_body = build_xnu_route_message(0x04, 0x401, 0x3, &[]);
        missing_body.resize(92, 0);
        missing_body[0..2].copy_from_slice(&92u16.to_ne_bytes());
        assert!(parse_darwin_arp_buffer(&missing_body).is_empty());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn libc_darwin_route_abi_matches_xnu_layout() {
        use core::mem::{offset_of, size_of};
        assert_eq!(size_of::<libc::rt_msghdr>(), 92);
        assert_eq!(offset_of!(libc::rt_msghdr, rtm_msglen), 0);
        assert_eq!(offset_of!(libc::rt_msghdr, rtm_version), 2);
        assert_eq!(offset_of!(libc::rt_msghdr, rtm_type), 3);
        assert_eq!(offset_of!(libc::rt_msghdr, rtm_flags), 8);
        assert_eq!(offset_of!(libc::rt_msghdr, rtm_addrs), 12);
        assert_eq!(offset_of!(libc::rt_msghdr, rtm_inits), 32);
        assert_eq!(offset_of!(libc::rt_msghdr, rtm_rmx), 36);
        assert_eq!(size_of::<libc::rt_metrics>(), 56);
        assert_eq!(size_of::<libc::sockaddr_in>(), 16);
        assert_eq!(size_of::<libc::sockaddr_dl>(), 20);
        assert_eq!(offset_of!(libc::sockaddr_dl, sdl_type), 4);
        assert_eq!(offset_of!(libc::sockaddr_dl, sdl_nlen), 5);
        assert_eq!(offset_of!(libc::sockaddr_dl, sdl_alen), 6);
        assert_eq!(offset_of!(libc::sockaddr_dl, sdl_slen), 7);
        assert_eq!(offset_of!(libc::sockaddr_dl, sdl_data), 8);
        assert_eq!(libc::RTM_GET, 0x04);
        assert_eq!(libc::RTF_LLINFO, 0x400);
        assert_eq!(libc::RTA_DST, 0x1);
        assert_eq!(libc::RTA_GATEWAY, 0x2);
        assert_eq!(libc::AF_LINK, 18);
    }
}
