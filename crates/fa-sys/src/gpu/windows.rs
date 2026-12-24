//! Read-only WDDM process statistics. No counter registration or GPU context.
#![allow(unsafe_code)]

use super::{Metrics, Observations};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use windows_sys::Wdk::Graphics::Direct3D::*;
use windows_sys::Win32::Foundation::LUID;
use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_INFORMATION};

/// One process handle pins the identity even if the child exits between polls.
#[derive(Debug)]
pub struct Monitor {
    process: OwnedHandle,
    adapters: Vec<Adapter>,
    observations: Observations,
}

impl Monitor {
    /// Start immediately after spawning the command. Node times are cumulative
    /// since this process first used the device, including before the first poll.
    pub fn start(pid: u32) -> Option<Self> {
        // d3dkmthk.h fixes this query's 64-bit ABI at 0x328 bytes. Decline
        // other layouts because the call takes no result buffer size.
        if pid == 0 || size_of::<D3DKMT_QUERYSTATISTICS>() != 0x328 {
            return None;
        }
        // SAFETY: read-only access, non-inheritable. OpenProcess returns null
        // on failure. Never pass a null process as a process-specific query.
        let raw = unsafe { OpenProcess(PROCESS_QUERY_INFORMATION, 0, pid) };
        if raw.is_null() {
            return None;
        }
        // SAFETY: OpenProcess transferred a new, non-null, owned kernel handle.
        let process = unsafe { OwnedHandle::from_raw_handle(raw) };
        let adapters = adapters()?;
        let observations = Observations::new(adapters.len());
        let mut monitor = Self { process, adapters, observations };
        monitor.sample();
        Some(monitor)
    }

    /// Take one allocation-free reading across the adapters present at launch.
    pub fn sample(&mut self) {
        self.observations.record(self.adapters.iter().map(|a| a.read(&self.process)));
    }

    /// Do not combine counters from different device configurations.
    pub fn finish(self) -> Option<Metrics> {
        let metrics = self.observations.finish()?;
        (self.adapters == adapters()?).then_some(metrics)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Adapter {
    luid: (u32, i32),
    nodes: u32,
    dedicated: bool,
}

impl Adapter {
    fn describe(luid: LUID) -> Option<Self> {
        let mut query =
            D3DKMT_QUERYSTATISTICS { Type: D3DKMT_QUERYSTATISTICS_ADAPTER, AdapterLuid: luid, ..Default::default() };
        // SAFETY: the initialized query has the adapter discriminant and an
        // exclusive, writable result buffer despite the SDK's const signature.
        let info = unsafe {
            if D3DKMTQueryStatistics(&raw mut query) != 0 {
                return None;
            }
            query.QueryResult.AdapterInformation
        };
        // Bound work even for unexpected driver output. WDDM exposes two
        // memory groups (local and non-local) only on discrete adapters.
        if info.NodeCount > 256 {
            return None;
        }
        // SAFETY: the low two bits of the adapter flags union are
        // NumberOfMemoryGroups in d3dkmthk.h. A missing flag excludes memory.
        let dedicated = unsafe { info.Flags.Anonymous.Value } & 3 == 2;
        Some(Self { luid: (luid.LowPart, luid.HighPart), nodes: info.NodeCount, dedicated })
    }

    fn read(&self, process: &OwnedHandle) -> (Option<u64>, Option<u64>) {
        let mut query = D3DKMT_QUERYSTATISTICS {
            Type: D3DKMT_QUERYSTATISTICS_PROCESS_NODE,
            AdapterLuid: LUID { LowPart: self.luid.0, HighPart: self.luid.1 },
            hProcess: process.as_raw_handle(),
            ..Default::default()
        };
        let ticks = (0..self.nodes).try_fold(0u64, |sum, node| {
            query.Anonymous.QueryProcessNode = D3DKMT_QUERYSTATISTICS_QUERY_NODE { NodeId: node };
            // SAFETY: the live process handle and node selector match Type.
            // Read only the corresponding union field on success. A PID
            // without a context on this adapter typically fails at node 0.
            let elapsed = unsafe {
                if D3DKMTQueryStatistics(&raw mut query) != 0 {
                    return None;
                }
                query.QueryResult.ProcessNodeInformation.RunningTime
            };
            sum.checked_add(u64::try_from(elapsed).ok()?)
        });
        if !self.dedicated {
            return (ticks, None);
        }
        query.Type = D3DKMT_QUERYSTATISTICS_PROCESS_SEGMENT_GROUP;
        query.Anonymous.QueryProcessSegmentGroup = D3DKMT_MEMORY_SEGMENT_GROUP_LOCAL;
        // SAFETY: the selected process-local group matches Type. No output
        // from the previous call is read if this request fails.
        let bytes = unsafe {
            if D3DKMTQueryStatistics(&raw mut query) == 0 {
                Some(query.QueryResult.ProcessSegmentGroupInformation.Usage)
            } else {
                None
            }
        };
        (ticks, bytes)
    }
}

fn hardware(handle: u32) -> Option<bool> {
    let mut kind = D3DKMT_ADAPTERTYPE::default();
    let mut query = D3DKMT_QUERYADAPTERINFO {
        hAdapter: handle,
        Type: KMTQAITYPE_ADAPTERTYPE,
        pPrivateDriverData: (&raw mut kind).cast(),
        PrivateDriverDataSize: u32::try_from(size_of::<D3DKMT_ADAPTERTYPE>()).ok()?,
    };
    // SAFETY: the enumeration handle is still open, and the output type
    // and size match this query. SoftwareDevice is bit 2 in d3dkmthk.h.
    unsafe {
        if D3DKMTQueryAdapterInfo(&mut query) != 0 {
            return None;
        }
        Some(kind.Anonymous.Value & (1 << 2) == 0)
    }
}

fn adapters() -> Option<Vec<Adapter>> {
    let mut list = D3DKMT_ENUMADAPTERS::default();
    // SAFETY: the fixed-size adapter array and count are initialized, writable
    // and exclusively borrowed for the synchronous enumeration.
    if unsafe { D3DKMTEnumAdapters(&mut list) } != 0 {
        return None;
    }
    // QueryStatistics uses LUIDs. Close all enumeration handles even if a
    // capability lookup fails partway through.
    let mut devices = Vec::new();
    let mut complete = true;
    for entry in list.Adapters.iter().take(list.NumAdapters as usize) {
        if entry.hAdapter != 0 {
            match hardware(entry.hAdapter) {
                Some(true) => devices.push(entry.AdapterLuid),
                Some(false) => (),
                None => complete = false,
            }
            // SAFETY: successful enumeration returned this owned D3DKMT handle.
            unsafe {
                D3DKMTCloseAdapter(&D3DKMT_CLOSEADAPTER { hAdapter: entry.hAdapter });
            }
        } else {
            complete = false;
        }
    }
    if !complete || list.NumAdapters as usize > list.Adapters.len() {
        return None;
    }
    let mut result = devices.into_iter().map(Adapter::describe).collect::<Option<Vec<_>>>()?;
    result.sort_unstable_by_key(|a| a.luid);
    result.dedup_by_key(|a| a.luid);
    (!result.is_empty()).then_some(result)
}
