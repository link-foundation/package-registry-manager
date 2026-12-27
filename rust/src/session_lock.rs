//! Pause browser interaction while the maintainer's console is locked.
use std::{future::Future, time::Duration};
use tokio::time::{sleep, Instant};

#[cfg(any(test, target_os = "macos"))]
fn parse_console_locked(plist: &str) -> Option<bool> {
    let (_, value) = plist.split_once("<key>IOConsoleLocked</key>")?;
    let value = value.trim_start();
    if value.starts_with("<true/>") {
        Some(true)
    } else if value.starts_with("<false/>") {
        Some(false)
    } else {
        None
    }
}

#[derive(Default)]
pub struct ConsoleLock {
    pub(crate) interrupted: bool,
    awaiting_unlock: bool,
    previous: Option<(Instant, Option<bool>)>,
}

impl ConsoleLock {
    async fn locked(&mut self, now: Instant, read: impl Future<Output = Option<bool>>) -> bool {
        const CACHE: Duration = Duration::from_millis(1500);
        if let Some((at, cached)) = self.previous {
            if now.duration_since(at) < CACHE {
                return cached == Some(true);
            }
        }
        let locked = read.await;
        self.previous = Some((now, locked));
        locked == Some(true)
    }

    pub async fn wait(&mut self, focus: impl Future<Output = ()>) -> Duration {
        self.wait_with(
            read_console_locked,
            wake_display(),
            focus,
            Duration::from_secs(1),
            |message| eprintln!("{message}"),
        )
        .await
    }

    async fn wait_with<R: Future<Output = Option<bool>>>(
        &mut self,
        mut read: impl FnMut() -> R,
        wake: impl Future<Output = ()>,
        focus: impl Future<Output = ()>,
        interval: Duration,
        log: impl Fn(&str),
    ) -> Duration {
        let start = Instant::now();
        if !self.awaiting_unlock && !self.locked(start, read()).await {
            return Duration::ZERO;
        }
        log("The screen is locked; waiting for you to unlock it before continuing.");
        self.interrupted = true;
        self.awaiting_unlock = true;
        wake.await;
        let mut failures = 0;
        loop {
            sleep(interval).await;
            match read().await {
                Some(false) => {
                    self.awaiting_unlock = false;
                    self.previous = Some((Instant::now(), Some(false)));
                    break;
                }
                Some(true) => failures = 0,
                None => {
                    failures += 1;
                    if failures == 3 {
                        log("Console lock state unavailable; waiting for a confirmed unlock.");
                    }
                }
            }
        }
        log("Screen unlocked; continuing.");
        focus.await;
        start.elapsed()
    }
}

#[cfg(target_os = "macos")]
async fn read_console_locked() -> Option<bool> {
    let output = mac_command("ioreg", &["-n", "Root", "-d1", "-a"]).await?;
    output.status.success().then_some(())?;
    parse_console_locked(std::str::from_utf8(&output.stdout).ok()?)
}

#[cfg(not(target_os = "macos"))]
fn read_console_locked() -> std::future::Ready<Option<bool>> {
    std::future::ready(None)
}

#[cfg(target_os = "macos")]
async fn wake_display() {
    let _ = mac_command("caffeinate", &["-u", "-t", "1"]).await;
}

#[cfg(not(target_os = "macos"))]
fn wake_display() -> std::future::Ready<()> {
    std::future::ready(())
}

#[cfg(target_os = "macos")]
pub async fn mac_command(program: &str, arguments: &[&str]) -> Option<std::process::Output> {
    let mut command = tokio::process::Command::new(program);
    let output = command.args(arguments).kill_on_drop(true).output();
    tokio::time::timeout(Duration::from_secs(20), output)
        .await
        .ok()?
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        cell::{Cell, RefCell},
        future::ready,
    };

    #[test]
    fn reads_the_macos_console_lock_flag() {
        assert_eq!(
            parse_console_locked("<key>IOConsoleLocked</key> \n <true/>"),
            Some(true)
        );
        assert_eq!(
            parse_console_locked("<key>IOConsoleLocked</key><false/>"),
            Some(false)
        );
        assert_eq!(parse_console_locked("<dict></dict>"), None);
    }

    #[tokio::test]
    async fn reuses_readings_then_waits_for_unlock_and_restores_focus() {
        let mut lock = ConsoleLock::default();
        let start = Instant::now();
        assert!(lock.locked(start, ready(Some(true))).await);
        assert!(
            lock.locked(start + Duration::from_millis(100), ready(Some(false)))
                .await
        );
        assert!(
            !lock
                .locked(start + Duration::from_secs(2), ready(Some(false)))
                .await
        );
        lock.previous = Some((start - Duration::from_secs(3), Some(true)));
        let reads = Cell::new(0);
        let events = RefCell::new(Vec::new());
        let waited = lock
            .wait_with(
                || {
                    reads.set(reads.get() + 1);
                    ready(match reads.get() {
                        1 | 3 => Some(true),
                        2 => None,
                        _ => Some(false),
                    })
                },
                async {
                    events.borrow_mut().push("wake".to_owned());
                },
                async {
                    events.borrow_mut().push("focus".to_owned());
                },
                Duration::from_millis(100),
                |message| events.borrow_mut().push(message.to_owned()),
            )
            .await;
        assert_eq!(reads.get(), 4);
        assert!(waited >= Duration::from_millis(300));
        assert!(events.into_inner().iter().map(String::as_str).eq([
            "The screen is locked; waiting for you to unlock it before continuing.",
            "wake",
            "Screen unlocked; continuing.",
            "focus"
        ]));
    }
}
