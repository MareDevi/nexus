//! A presentation belongs to the generation sampled before rendering. Render
//! threads only touch atomics, never the control lock or synchronous mpv APIs.
use crate::playback::SessionTag;
use std::sync::{
    Mutex, MutexGuard,
    atomic::{AtomicU64, Ordering},
};
use std::time::Instant;

#[derive(Default)]
pub(crate) struct Gate {
    state: Mutex<State>,
    waiting: AtomicU64,
    submitted: AtomicU64,
    failed: AtomicU64,
}

#[derive(Default)]
pub(crate) struct State {
    pub tag: SessionTag,
    pub generation: u64,
    pub user_paused: bool,
    pub started: Option<Instant>,
    pub restarted: bool,
    pub audio_only: bool,
    pub warned: bool,
}

impl Gate {
    pub fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn begin(&self, tag: SessionTag, paused: bool) -> u64 {
        let mut s = self.lock();
        *s = State {
            generation: s.generation + 1,
            tag,
            user_paused: paused,
            started: Some(Instant::now()),
            ..Default::default()
        };
        // An outgoing file may still repaint while loadfile is replacing it.
        self.waiting.store(0, Ordering::Release);
        s.generation
    }

    pub fn switch(&self, tag: SessionTag, paused: bool) -> Option<u64> {
        let mut s = self.lock();
        if s.tag != tag || s.audio_only {
            return None;
        }
        if s.started.is_none() {
            s.user_paused = paused;
        }
        s.generation += 1;
        s.started = Some(Instant::now());
        s.warned = false;
        // Old OSD and pause redraws can still arrive during shader I/O.
        self.waiting.store(0, Ordering::Release);
        Some(s.generation)
    }

    pub fn arm(&self, generation: u64) -> bool {
        let s = self.lock();
        if s.started.is_none() || s.generation != generation {
            return false;
        }
        self.waiting.store(generation, Ordering::Release);
        true
    }

    pub fn cancel(&self, tag: Option<SessionTag>) {
        let mut s = self.lock();
        if tag.is_none_or(|t| t == s.tag) {
            s.started = None;
            self.waiting.store(0, Ordering::Release);
        }
    }

    pub fn ticket(&self) -> u64 {
        self.waiting.load(Ordering::Acquire)
    }

    pub fn is_submitted(&self, ticket: u64) -> bool {
        ticket != 0 && self.submitted.load(Ordering::Acquire) == ticket
    }

    pub fn submit(&self, ticket: u64) -> bool {
        ticket != 0
            && ticket == self.ticket()
            && self.submitted.fetch_max(ticket, Ordering::AcqRel) < ticket
    }

    #[cfg(any(test, target_os = "linux"))]
    pub fn fail(&self, ticket: u64) {
        if ticket != 0 && self.ticket() == ticket {
            self.failed.fetch_max(ticket, Ordering::AcqRel);
        }
    }

    pub fn failed(&self, s: &State) -> bool {
        s.started.is_some()
            && self.failed.load(Ordering::Acquire) == s.generation
            && !self.is_submitted(s.generation)
    }

    pub fn release(&self, s: &mut State, tag: SessionTag) -> bool {
        if s.tag != tag
            || s.started.is_none()
            || !s.restarted
            || (!s.audio_only && !self.is_submitted(s.generation))
        {
            return false;
        }
        self.waiting.store(0, Ordering::Release);
        s.started = None;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presentation_and_restart_are_both_required_in_either_order() {
        for frame_first in [true, false] {
            let g = Gate::default();
            let tag = SessionTag::default();
            let ticket = g.begin(tag, false);
            assert!(!g.submit(ticket));
            assert!(g.arm(ticket));
            let mut s = g.lock();
            if frame_first {
                assert!(g.submit(g.ticket()));
            } else {
                s.restarted = true;
            }
            assert!(!g.release(&mut s, tag));
            s.restarted = true;
            g.submit(g.ticket());
            assert!(g.release(&mut s, tag));
            assert!(!g.release(&mut s, tag));
        }
    }

    #[test]
    fn old_frames_stop_and_late_end_file_cannot_resume_replacement() {
        let g = Gate::default();
        let old = SessionTag::default();
        let mut new = old;
        new.load_generation += 1;
        assert!(g.arm(g.begin(old, false)));
        let stale = g.ticket();
        assert!(g.arm(g.begin(new, true)));
        g.cancel(Some(old));
        assert!(!g.submit(stale));
        let ticket = g.ticket();
        assert!(g.submit(ticket));
        g.cancel(None);
        assert!(!g.submit(ticket));
        assert_eq!(g.ticket(), 0);
    }

    #[test]
    fn only_latest_shader_can_resume_and_user_pause_survives_switches() {
        let g = Gate::default();
        let tag = SessionTag::default();
        g.begin(tag, false);
        g.lock().restarted = true;
        let first = g.switch(tag, false).unwrap();
        g.lock().user_paused = true;
        let last = g.switch(tag, false).unwrap();
        assert!(!g.arm(first));
        assert!(!g.submit(last));
        assert!(g.arm(last));
        assert!(!g.submit(first));
        assert!(g.submit(last));
        let mut s = g.lock();
        assert!(g.release(&mut s, tag));
        assert!(s.user_paused);
    }

    #[test]
    fn stale_failure_cannot_abort_a_later_render() {
        let g = Gate::default();
        let tag = SessionTag::default();
        assert!(g.arm(g.begin(tag, false)));
        let old = g.ticket();
        g.fail(old);
        assert!(g.failed(&g.lock()));
        g.switch(tag, false);
        g.fail(old);
        assert!(!g.failed(&g.lock()));
    }

    #[test]
    fn audio_only_does_not_require_presentation_or_override_pause() {
        let g = Gate::default();
        let tag = SessionTag::default();
        g.begin(tag, false);
        let mut s = g.lock();
        s.user_paused = true;
        s.restarted = true;
        s.audio_only = true;
        assert!(g.release(&mut s, tag));
        assert!(s.user_paused);
    }
}
