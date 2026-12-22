//! 同容器分轨只下载一份字节缓存；各音轨的解封装、定位与取消仍彼此独立。
use super::{open_stream, ReadSeek, StreamOptions};
use ffmpeg_audio::core::http_startup::HttpStartupBudget;
use std::{
    io::{self, Cursor, Read, Seek, SeekFrom},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

/// 缓存随最后一个分轨读者/音源快照释放，不加入全局缓存，也不占用原声输出线程。
#[derive(Clone)]
pub(crate) struct SharedInput {
    bytes: Arc<[u8]>,
}

impl SharedInput {
    pub(crate) fn download(
        url: &str,
        interrupt: Arc<AtomicBool>,
        options: &StreamOptions,
    ) -> Result<Arc<Self>, String> {
        let mut options = options.clone();
        // 一个地址失败后及时交给下一候选，不进入同地址重连退避。
        let budget =
            HttpStartupBudget::new(options.network_timeout.min(Duration::from_secs(8)), None);
        options.startup_budget = Some(budget.clone());
        let mut source = open_stream(url, interrupt.clone(), &options)?;
        let mut bytes = Vec::new();
        let mut block = [0u8; 64 * 1024];
        loop {
            if interrupt.load(Ordering::Acquire) {
                return Err("shared audio input download cancelled".into());
            }
            let count = source
                .read(&mut block)
                .map_err(|error| format!("shared audio input download failed: {error}"))?;
            if count == 0 {
                break;
            }
            // 伴唱文件通常只有数 MB；限制单文件大小，避免异常/直播地址无限占用内存。
            if bytes.len().saturating_add(count) > 128 * 1024 * 1024 {
                return Err("shared audio input exceeds 128 MiB".into());
            }
            bytes.extend_from_slice(&block[..count]);
        }
        if bytes.is_empty() || (budget.active() && budget.remaining().is_zero()) {
            return Err("shared audio input ended before a complete download".into());
        }
        budget.complete();
        Ok(Arc::new(Self {
            bytes: bytes.into(),
        }))
    }

    pub(crate) fn reader(&self, interrupt: Arc<AtomicBool>) -> Box<dyn ReadSeek> {
        Box::new(SharedInputReader {
            cursor: Cursor::new(self.bytes.clone()),
            interrupt,
        })
    }

    pub(crate) fn len(&self) -> usize {
        self.bytes.len()
    }
}

struct SharedInputReader {
    cursor: Cursor<Arc<[u8]>>,
    interrupt: Arc<AtomicBool>,
}

impl SharedInputReader {
    fn check_cancelled(&self) -> io::Result<()> {
        if self.interrupt.load(Ordering::Acquire) {
            Err(io::Error::new(
                io::ErrorKind::Interrupted,
                "audio lane cancelled",
            ))
        } else {
            Ok(())
        }
    }
}

impl Read for SharedInputReader {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        self.check_cancelled()?;
        self.cursor.read(bytes)
    }
}

impl Seek for SharedInputReader {
    fn seek(&mut self, position: SeekFrom) -> io::Result<u64> {
        self.check_cancelled()?;
        self.cursor.seek(position)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input() -> Arc<SharedInput> {
        Arc::new(SharedInput {
            bytes: Arc::from(&b"0123456789"[..]),
        })
    }

    #[test]
    fn readers_share_bytes_but_keep_independent_cursors_and_cache_lifetime() {
        let input = input();
        let mut first = SharedInputReader {
            cursor: Cursor::new(input.bytes.clone()),
            interrupt: Arc::new(AtomicBool::new(false)),
        };
        let mut second = SharedInputReader {
            cursor: Cursor::new(input.bytes.clone()),
            interrupt: Arc::new(AtomicBool::new(false)),
        };
        // 比较底层 Arc，而不是仅验证内容相同，防止读者悄悄复制整份缓存。
        assert!(Arc::ptr_eq(first.cursor.get_ref(), second.cursor.get_ref()));
        assert!(Arc::ptr_eq(first.cursor.get_ref(), &input.bytes));
        assert_eq!(input.len(), 10);
        drop(input);

        let mut bytes = [0; 3];
        first.read_exact(&mut bytes).unwrap();
        assert_eq!(&bytes, b"012");
        assert_eq!(second.seek(SeekFrom::End(-3)).unwrap(), 7);
        second.read_exact(&mut bytes).unwrap();
        assert_eq!(&bytes, b"789");
        assert_eq!(first.seek(SeekFrom::Current(2)).unwrap(), 5);
        first.read_exact(&mut bytes).unwrap();
        assert_eq!(&bytes, b"567");
        assert_eq!(second.read(&mut bytes).unwrap(), 0);
        assert!(first.seek(SeekFrom::Current(-20)).is_err());
        assert_eq!(first.cursor.position(), 8, "失败定位不能移动游标");
    }

    #[test]
    fn cancelling_one_reader_does_not_cancel_sibling_or_new_cached_readers() {
        let input = input();
        let cancelled = Arc::new(AtomicBool::new(false));
        let sibling_interrupt = Arc::new(AtomicBool::new(false));
        let mut first = input.reader(cancelled.clone());
        let mut sibling = input.reader(sibling_interrupt.clone());
        let mut bytes = [0; 2];
        first.read_exact(&mut bytes).unwrap();
        cancelled.store(true, Ordering::Release);
        assert_eq!(
            first.read(&mut bytes).unwrap_err().kind(),
            io::ErrorKind::Interrupted
        );
        assert_eq!(
            first.seek(SeekFrom::Start(0)).unwrap_err().kind(),
            io::ErrorKind::Interrupted
        );
        drop(first);

        assert!(!sibling_interrupt.load(Ordering::Acquire));
        sibling.read_exact(&mut bytes).unwrap();
        assert_eq!(&bytes, b"01");
        sibling.seek(SeekFrom::Start(8)).unwrap();
        sibling.read_exact(&mut bytes).unwrap();
        assert_eq!(&bytes, b"89");
        let mut reopened = input.reader(Arc::new(AtomicBool::new(false)));
        drop(input);
        let mut all = Vec::new();
        reopened.read_to_end(&mut all).unwrap();
        assert_eq!(all, b"0123456789");
    }

    #[test]
    fn already_cancelled_reader_rejects_reads_and_seeks_immediately() {
        let input = input();
        let mut reader = input.reader(Arc::new(AtomicBool::new(true)));
        assert_eq!(
            reader.read(&mut [0; 1]).unwrap_err().kind(),
            io::ErrorKind::Interrupted
        );
        assert_eq!(
            reader.seek(SeekFrom::End(0)).unwrap_err().kind(),
            io::ErrorKind::Interrupted
        );
        assert_eq!(input.len(), 10, "取消不应破坏不可变字节缓存");
    }
}
