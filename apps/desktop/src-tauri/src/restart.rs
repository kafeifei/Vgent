//! Whether the shell starts the embedded server again after it died under the
//! app. A task left running for hours has nobody to reopen Vgent for it, and the
//! server continues an interrupted turn on its next start by itself.
//!
//! Only the decision lives here: how often, and how long to wait first. Starting
//! the process, and never doing so during a quit, is `main.rs`.

use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};

/// The wait before each restart inside one window, and so how many there are:
/// a server that keeps dying is not helped by a fourth try. Past these the shell
/// says so and quits, as it did before it restarted anything.
const BACKOFF: [Duration; 3] = [
    Duration::from_secs(1),
    Duration::from_secs(5),
    Duration::from_secs(15),
];
const WINDOW: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, PartialEq, Eq)]
pub enum Decision {
    /// Start it again after `delay`; `attempt` counts from 1 inside the window.
    Restart {
        attempt: usize,
        delay: Duration,
    },
    GiveUp(GiveUp),
}

#[derive(Debug, PartialEq, Eq)]
pub enum GiveUp {
    /// As many restarts inside the window as the policy allows already.
    TooOften { restarts: usize, window: Duration },
    /// The files this launch runs from are no longer the build it started:
    /// Vgent.app was replaced under it. The new build needs its own shell.
    BuildReplaced,
}

impl GiveUp {
    /// For the log.
    pub fn reason(&self) -> String {
        match self {
            Self::TooOften { restarts, window } => format!(
                "{} 分钟内已自动重启 {restarts} 次，不再重启",
                window.as_secs() / 60
            ),
            Self::BuildReplaced => {
                "工作台文件已不是启动时的那个版本（应用被替换过），不自动重启".into()
            }
        }
    }
}

/// The restarts of one launch. Each call is one unexpected exit of a server
/// that had come up; a start that fails is never asked about here.
pub struct RestartPolicy {
    backoff: &'static [Duration],
    window: Duration,
    /// When each restart still inside the window was granted, oldest first.
    granted: VecDeque<Instant>,
}

/// At most 3 restarts in 10 minutes, after 1, 5 and 15 seconds.
impl Default for RestartPolicy {
    fn default() -> Self {
        Self::new(&BACKOFF, WINDOW)
    }
}

impl RestartPolicy {
    pub fn new(backoff: &'static [Duration], window: Duration) -> Self {
        Self {
            backoff,
            window,
            granted: VecDeque::new(),
        }
    }

    /// How many restarts one window allows.
    pub fn limit(&self) -> usize {
        self.backoff.len()
    }

    pub fn window(&self) -> Duration {
        self.window
    }

    pub fn on_unexpected_exit(&mut self, now: Instant, same_build: bool) -> Decision {
        if !same_build {
            return Decision::GiveUp(GiveUp::BuildReplaced);
        }
        while self
            .granted
            .front()
            .is_some_and(|at| now.saturating_duration_since(*at) >= self.window)
        {
            self.granted.pop_front();
        }
        let Some(delay) = self.backoff.get(self.granted.len()).copied() else {
            return Decision::GiveUp(GiveUp::TooOften {
                restarts: self.limit(),
                window: self.window,
            });
        };
        self.granted.push_back(now);
        Decision::Restart {
            attempt: self.granted.len(),
            delay,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn restart(attempt: usize, seconds: u64) -> Decision {
        Decision::Restart {
            attempt,
            delay: Duration::from_secs(seconds),
        }
    }

    fn too_often() -> Decision {
        Decision::GiveUp(GiveUp::TooOften {
            restarts: 3,
            window: WINDOW,
        })
    }

    #[test]
    fn three_restarts_back_off_and_the_fourth_exit_gives_up() {
        let start = Instant::now();
        let mut policy = RestartPolicy::default();
        assert_eq!(policy.on_unexpected_exit(start, true), restart(1, 1));
        assert_eq!(
            policy.on_unexpected_exit(start + Duration::from_secs(60), true),
            restart(2, 5)
        );
        assert_eq!(
            policy.on_unexpected_exit(start + Duration::from_secs(120), true),
            restart(3, 15)
        );
        // One second short of the first restart leaving the window.
        let fourth = start + WINDOW - Duration::from_secs(1);
        assert_eq!(policy.on_unexpected_exit(fourth, true), too_often());
        // Giving up grants nothing, so asking again changes nothing.
        assert_eq!(policy.on_unexpected_exit(fourth, true), too_often());
    }

    #[test]
    fn a_restart_older_than_the_window_no_longer_counts() {
        let start = Instant::now();
        let mut policy = RestartPolicy::default();
        for (index, seconds) in [0, 60, 120].into_iter().enumerate() {
            assert!(matches!(
                policy.on_unexpected_exit(start + Duration::from_secs(seconds), true),
                Decision::Restart { attempt, .. } if attempt == index + 1
            ));
        }
        // Exactly ten minutes after the first one: two are left inside the window.
        assert_eq!(
            policy.on_unexpected_exit(start + WINDOW, true),
            restart(3, 15)
        );
        assert_eq!(
            policy.on_unexpected_exit(start + WINDOW + Duration::from_secs(1), true),
            too_often()
        );
    }

    #[test]
    fn a_quiet_stretch_starts_over_at_the_shortest_wait() {
        let start = Instant::now();
        let mut policy = RestartPolicy::default();
        assert_eq!(policy.on_unexpected_exit(start, true), restart(1, 1));
        assert_eq!(
            policy.on_unexpected_exit(start + Duration::from_secs(5), true),
            restart(2, 5)
        );
        // Hours later, as in a task left running overnight.
        let later = start + Duration::from_secs(6 * 60 * 60);
        assert_eq!(policy.on_unexpected_exit(later, true), restart(1, 1));
    }

    #[test]
    fn a_replaced_build_is_never_restarted_and_uses_up_nothing() {
        let start = Instant::now();
        let mut policy = RestartPolicy::default();
        assert_eq!(
            policy.on_unexpected_exit(start, false),
            Decision::GiveUp(GiveUp::BuildReplaced)
        );
        assert_eq!(policy.on_unexpected_exit(start, true), restart(1, 1));
    }

    #[test]
    fn the_reasons_name_the_limit() {
        let mut policy = RestartPolicy::default();
        assert_eq!((policy.limit(), policy.window()), (3, WINDOW));
        let now = Instant::now();
        for _ in 0..3 {
            policy.on_unexpected_exit(now, true);
        }
        let Decision::GiveUp(why) = policy.on_unexpected_exit(now, true) else {
            panic!("a fourth restart was granted");
        };
        assert_eq!(why.reason(), "10 分钟内已自动重启 3 次，不再重启");
        assert!(GiveUp::BuildReplaced.reason().contains("替换"));
    }
}
