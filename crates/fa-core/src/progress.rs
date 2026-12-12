//! How long-running operations say what they are doing. The engine emits events; the CLI turns
//! them into spinners and lines, `--json` and the MCP server drop or log them. Library code never
//! prints.

/// One thing worth telling the user. Text is plain: no colours, no trailing punctuation.
#[derive(Debug, Clone, PartialEq)]
pub enum ProgressEvent {
    /// A new step began: "measuring import-orders".
    Step(String),
    /// A detail of the current step: "run 3 of 7".
    Detail(String),
    /// Countable progress within the current step.
    Tick { done: u64, total: u64 },
    /// The current step finished, with a short result: "1.84s, 312 queries".
    Done(String),
    /// Something the user should read even in quiet output.
    Warn(String),
    /// A line of permanent output that belongs between steps: an attempt's outcome, a kept change.
    Line(String),
}

pub trait Progress: Send + Sync {
    fn emit(&self, event: ProgressEvent);

    fn step(&self, text: &str) {
        self.emit(ProgressEvent::Step(text.to_string()));
    }
    fn detail(&self, text: &str) {
        self.emit(ProgressEvent::Detail(text.to_string()));
    }
    fn tick(&self, done: u64, total: u64) {
        self.emit(ProgressEvent::Tick { done, total });
    }
    fn done(&self, text: &str) {
        self.emit(ProgressEvent::Done(text.to_string()));
    }
    fn warn(&self, text: &str) {
        self.emit(ProgressEvent::Warn(text.to_string()));
    }
    fn line(&self, text: &str) {
        self.emit(ProgressEvent::Line(text.to_string()));
    }
}

/// Says nothing.
#[derive(Debug, Clone, Copy, Default)]
pub struct NoProgress;

impl Progress for NoProgress {
    fn emit(&self, _event: ProgressEvent) {}
}

/// Collects events, for tests.
#[derive(Debug, Default)]
pub struct Recorded(pub std::sync::Mutex<Vec<ProgressEvent>>);

impl Progress for Recorded {
    fn emit(&self, event: ProgressEvent) {
        if let Ok(mut events) = self.0.lock() {
            events.push(event);
        }
    }
}

impl Recorded {
    pub fn events(&self) -> Vec<ProgressEvent> {
        self.0.lock().map(|e| e.clone()).unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn helpers_emit_events() {
        let r = Recorded::default();
        let p: &dyn Progress = &r;
        p.step("measuring");
        p.tick(1, 3);
        p.done("1.2s");
        NoProgress.warn("ignored");
        assert_eq!(
            r.events(),
            [
                ProgressEvent::Step("measuring".into()),
                ProgressEvent::Tick { done: 1, total: 3 },
                ProgressEvent::Done("1.2s".into())
            ]
        );
    }
}
