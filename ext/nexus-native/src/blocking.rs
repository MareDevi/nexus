use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};
use std::thread;

struct ThreadFutureState<T> {
    result: Option<T>,
    waker: Option<Waker>,
}

struct ThreadFuture<T> {
    state: Arc<Mutex<ThreadFutureState<T>>>,
}

impl<T> Future for ThreadFuture<T> {
    type Output = T;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(val) = guard.result.take() {
            Poll::Ready(val)
        } else {
            guard.waker = Some(cx.waker().clone());
            Poll::Pending
        }
    }
}

pub(super) fn run_on_thread<T, F>(f: F) -> impl Future<Output = T>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    let state = Arc::new(Mutex::new(ThreadFutureState {
        result: None,
        waker: None,
    }));
    let worker_state = Arc::clone(&state);
    thread::spawn(move || {
        let value = f();
        let mut guard = worker_state.lock().unwrap_or_else(|e| e.into_inner());
        guard.result = Some(value);
        if let Some(waker) = guard.waker.take() {
            waker.wake();
        }
    });
    ThreadFuture { state }
}
