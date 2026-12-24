//! Optional Linux DRM client counters. See docs.kernel.org/gpu/drm-usage-stats.html.
use super::{Coverage, Instant, Metrics};
use std::collections::{BTreeMap, BTreeSet};

#[cfg(target_os = "linux")]
use std::{fs, io::Read, os::fd::AsRawFd, path::Path};

#[cfg(target_os = "linux")]
#[derive(Debug)]
pub struct Monitor {
    process: fs::File,
    counters: Option<Counters>,
}

#[cfg(target_os = "linux")]
impl Monitor {
    pub fn start(pid: u32) -> Option<Self> {
        if pid == 0 || !Path::new("/dev/dri").is_dir() {
            return None;
        }
        // Pin this procfs directory. Resolving a numeric PID on each poll
        // could switch to a different process after the original exits.
        let process = fs::File::open(format!("/proc/{pid}")).ok()?;
        let mut monitor = Self { process, counters: Some(Counters::default()) };
        monitor.sample();
        monitor.counters.as_ref()?.started.then_some(monitor)
    }

    pub fn sample(&mut self) {
        let Some(counters) = &mut self.counters else { return };
        let root = format!("/proc/self/fd/{}", self.process.as_raw_fd());
        let Ok(entries) = fs::read_dir(format!("{root}/fd")) else { return };
        let mut frame = Frame::new();
        let mut devices = 0;
        for (index, entry) in entries.enumerate() {
            // Decline oversized tables rather than scanning an unbounded
            // number of descriptors every poll or silently taking a prefix.
            if index >= 512 {
                self.counters = None;
                return;
            }
            let Ok(entry) = entry else { continue };
            let Ok(path) = fs::read_link(entry.path()) else { continue };
            if path.parent() != Some(Path::new("/dev/dri")) {
                continue;
            }
            devices += 1;
            if devices > 32 {
                self.counters = None;
                return;
            }
            // Only read kernel fdinfo. Never open a descriptor's target.
            let Ok(file) = fs::File::open(Path::new(&root).join("fdinfo").join(entry.file_name())) else { continue };
            let mut text = String::new();
            if let Ok(1..=16384) = file.take(16385).read_to_string(&mut text) {
                add_client(&mut frame, &text);
            }
        }
        if counters.observe(frame).is_none() {
            self.counters = None;
        }
    }

    pub fn finish(self) -> Option<Metrics> {
        self.counters?.finish()
    }
}

// drm-client-id is unique globally or scoped to the PCI device. Duplicate
// descriptors on one device refer to the same underlying DRM client.
type Client = (String, String, u64);
type Frame = BTreeMap<Client, Reading>;

#[derive(Default)]
struct Reading {
    engines: BTreeMap<String, u64>,
    vram: u64,
    private: bool,
}

fn memory(value: &str) -> Option<u64> {
    let mut parts = value.split_ascii_whitespace();
    let value = parts.next()?.parse::<u64>().ok()?;
    let scale = match parts.next() {
        None => 1,
        Some("KiB") => 1024,
        Some("MiB") => 1024 * 1024,
        _ => return None,
    };
    if parts.next().is_some() {
        return None;
    }
    value.checked_mul(scale)
}

fn add_client(frame: &mut Frame, text: &str) {
    let mut fields = BTreeMap::new();
    for line in text.lines() {
        let Some((key, value)) = line.split_once(':') else { continue };
        if key.starts_with("drm-") && fields.insert(key, value.trim()).is_some() {
            return;
        }
    }
    let Some(&driver) = fields.get("drm-driver").filter(|d| !d.is_empty()) else { return };
    let Some(id) = fields.get("drm-client-id").and_then(|id| id.parse().ok()) else { return };
    let device = fields.get("drm-pdev").copied().unwrap_or_default();
    let key = (driver.to_owned(), device.to_owned(), id);
    if frame.contains_key(&key) {
        return;
    }
    let mut reading = Reading::default();
    let mut numbered = false;
    let mut bytes = Some(0u64);
    let mut private = true;
    for (&key, &value) in &fields {
        if let Some(engine) = key.strip_prefix("drm-engine-")
            && !engine.is_empty()
            && !engine.starts_with("capacity-")
            && let Some(ns) = value.strip_suffix(" ns").and_then(|v| v.trim().parse::<u64>().ok())
        {
            reading.engines.insert(engine.to_owned(), ns);
        }
        // Only dedicated VRAM, never system/UMA, total, active or GTT.
        if let Some(index) = key.strip_prefix("drm-resident-vram")
            && index.bytes().all(|b| b.is_ascii_digit())
        {
            numbered |= !index.is_empty();
            bytes = bytes.and_then(|total| total.checked_add(memory(value)?));
            private &= fields.get(format!("drm-shared-vram{index}").as_str()).and_then(|v| memory(v)) == Some(0);
        }
    }
    let resident = fields.contains_key("drm-resident-vram");
    if !resident && !numbered && driver == "amdgpu" {
        // Old AMD kernels expose this alias in place of resident-vram.
        bytes = fields.get("drm-memory-vram").and_then(|v| memory(v));
        private = false;
    }
    if !(resident && numbered) {
        reading.vram = bytes.unwrap_or_default();
        reading.private = private;
    }
    frame.insert(key, reading);
}

#[derive(Debug, Default)]
struct Counters {
    previous: BTreeMap<(Client, String), u64>,
    elapsed_ns: u64,
    peak: u64,
    samples: u32,
    started: bool,
    inherited: BTreeSet<Client>,
    coverage: Coverage,
    ambiguous_vram: bool,
}

impl Counters {
    fn observe(&mut self, frame: Frame) -> Option<()> {
        let mut active = false;
        let mut vram = 0u64;
        let mut private = true;
        let mut clients = 0;
        let mut engines = 0;
        if !self.started {
            self.inherited.extend(frame.keys().cloned());
        }
        for (client, reading) in frame {
            for (engine, ns) in reading.engines {
                // A descriptor already present in the launch snapshot can be
                // inherited. A client opened later owns its entire first burst.
                let initial = if self.inherited.contains(&client) { ns } else { 0 };
                let last = self.previous.entry((client.clone(), engine)).or_insert(initial);
                engines += 1;
                active |= ns > *last;
                self.elapsed_ns = self.elapsed_ns.checked_add(ns.saturating_sub(*last))?;
                *last = (*last).max(ns);
                if self.previous.len() > 1024 {
                    return None;
                }
            }
            if reading.vram > 0 {
                clients += 1;
                private &= reading.private;
                vram = vram.checked_add(reading.vram)?;
            }
        }
        // Different DRM clients can map the same buffers. Sum only when
        // the driver explicitly reports no shared VRAM for each client.
        if clients > 1 && !private {
            self.ambiguous_vram = true;
            vram = 0;
        }
        self.started = true;
        self.coverage.record(Instant::now(), engines > 0 && engines == self.previous.len(), active, vram);
        self.peak = self.peak.max(vram);
        self.samples = self.samples.saturating_add(u32::from(active || vram > 0));
        Some(())
    }

    fn finish(self) -> Option<Metrics> {
        let engine_ms = (self.elapsed_ns > 0).then_some(self.elapsed_ns as f64 / 1e6);
        let peak_vram_bytes = (self.peak > 0 && !self.ambiguous_vram).then_some(self.peak);
        (engine_ms.is_some() || peak_vram_bytes.is_some()).then_some(Metrics {
            engine_ms,
            peak_vram_bytes,
            samples: self.samples,
            engine_samples: self.coverage.engine_samples,
            vram_samples: self.coverage.vram_samples(),
            window_ms: self.coverage.window_ms(Instant::now()),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gpu::totals;

    fn sample(counters: &mut Counters, snapshots: &[&str]) {
        let mut frame = Frame::new();
        for text in snapshots {
            add_client(&mut frame, text);
        }
        assert!(counters.observe(frame).is_some());
    }

    #[test]
    fn duplicate_fds_and_closed_clients_do_not_change_totals() {
        let first = "drm-driver: amdgpu\ndrm-pdev: 0000:01:00.0\ndrm-client-id: 12\ndrm-engine-gfx: 7000000 ns\ndrm-engine-dma: 0 ns\ndrm-memory-vram: 10 MiB\ndrm-resident-vram: 10240 KiB\n";
        let second = first.replace("7000000", "8000000").replace("dma: 0", "dma: 500000");
        let mut counts = Counters::default();
        sample(&mut counts, &[first, first]);
        sample(&mut counts, &[&second, &second]);
        sample(&mut counts, &[]);
        assert_eq!(totals(counts.finish()), Some((Some(1.5), Some(10 << 20), 2)));
    }

    #[test]
    fn new_clients_keep_their_first_burst_even_with_an_inherited_client() {
        let inherited = "drm-driver: i915\ndrm-client-id: 3\ndrm-engine-render: 21000000 ns";
        let new = "drm-driver: i915\ndrm-client-id: 4\ndrm-engine-render: 31000000 ns";
        for first in [vec![], vec![inherited]] {
            let mut counts = Counters::default();
            sample(&mut counts, &first);
            sample(&mut counts, &[new, new]);
            sample(&mut counts, &[&new.replace("31000000", "32000000")]);
            assert_eq!(totals(counts.finish()), Some((Some(32.), None, 2)));
        }
    }

    #[test]
    fn a_temporary_engine_drop_preserves_the_high_water_mark() {
        let mut counts = Counters::default();
        for ns in [10, 20, 15, 25] {
            sample(&mut counts, &[&format!("drm-driver: i915\ndrm-client-id: 3\ndrm-engine-render: {ns} ns")]);
        }
        assert_eq!(totals(counts.finish()), Some((Some(0.000015), None, 2)));
    }

    #[test]
    fn devices_scope_client_ids_and_only_private_allocations_can_be_summed() {
        let one = "drm-driver: xe\ndrm-client-id: 2\ndrm-pdev: 0000:01:00.0\ndrm-resident-vram0: 1 MiB\ndrm-shared-vram0: 0\ndrm-resident-vram1: 512 KiB\ndrm-shared-vram1: 0\n";
        let two = one.replace("01:00", "02:00");
        let mut counts = Counters::default();
        sample(&mut counts, &[one, &two]);
        assert_eq!(totals(counts.finish()), Some((None, Some(3 << 20), 1)));
        let mut shared = Counters::default();
        sample(&mut shared, &[one]);
        sample(&mut shared, &[one, &two.replace("shared-vram0: 0", "shared-vram0: 128 KiB")]);
        assert_eq!(shared.finish(), None);
    }

    #[test]
    fn a_single_amd_reading_can_supply_memory_but_not_elapsed_time() {
        let mut counts = Counters::default();
        sample(
            &mut counts,
            &["drm-driver: amdgpu\ndrm-client-id: 7\ndrm-engine-gfx: 800000 ns\ndrm-memory-vram: 4096"],
        );
        sample(&mut counts, &[]);
        assert_eq!(totals(counts.finish()), Some((None, Some(4096), 1)));
    }

    #[test]
    fn incomplete_or_ambiguous_fdinfo_does_not_create_usage() {
        let mut counts = Counters::default();
        sample(
            &mut counts,
            &[
                "drm-driver: i915\ndrm-resident-vram: 10 MiB",
                "drm-driver: unknown\ndrm-client-id: 1\ndrm-memory-vram: 20 MiB\ndrm-total-vram: 30 MiB",
                "drm-driver: amdgpu\ndrm-client-id: 2\ndrm-resident-vram: 18446744073709551615 MiB",
                "drm-driver: xe\ndrm-client-id: 3\ndrm-cycles-rcs: 234\ndrm-resident-system: 3 MiB",
                "drm-driver: amdgpu\ndrm-client-id: 4\ndrm-engine-gfx: 45 ms\ndrm-engine-capacity-dma: 4",
                "drm-driver: xe\ndrm-client-id: 5\ndrm-resident-vram0: 7 KiB\ndrm-resident-vram: 7 KiB",
            ],
        );
        assert_eq!(counts.finish(), None);
    }
}
