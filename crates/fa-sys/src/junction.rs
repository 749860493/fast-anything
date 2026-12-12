//! Windows junctions: folder links that need no administrator rights.
#![allow(unsafe_code)]

use std::fs::OpenOptions;
use std::io;
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::path::Path;

use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT};
use windows_sys::Win32::System::IO::DeviceIoControl;
use windows_sys::Win32::System::Ioctl::FSCTL_SET_REPARSE_POINT;

/// `IO_REPARSE_TAG_MOUNT_POINT`: the tag junctions carry.
const MOUNT_POINT_TAG: u32 = 0xA000_0003;

/// Makes `link` a junction to the existing folder `target`. `link` must not exist. On failure
/// nothing is left behind.
pub(crate) fn create(target: &Path, link: &Path) -> io::Result<()> {
    let target = plain_path(&std::fs::canonicalize(target)?)?;
    let buffer = reparse_buffer(&target)?;
    std::fs::create_dir(link)?;
    let linked = set_reparse_point(link, &buffer);
    if linked.is_err() {
        let _ = std::fs::remove_dir(link);
    }
    linked
}

/// The path without the `\\?\` prefix canonicalising adds. Junctions to network shares are not
/// possible.
fn plain_path(path: &Path) -> io::Result<String> {
    let text = path.to_string_lossy();
    if text.starts_with(r"\\?\UNC\") || (text.starts_with(r"\\") && !text.starts_with(r"\\?\")) {
        return Err(io::Error::new(io::ErrorKind::Unsupported, "a junction cannot point to a network share"));
    }
    Ok(text.strip_prefix(r"\\?\").unwrap_or(&text).to_string())
}

/// The `REPARSE_DATA_BUFFER` of a mount point: header, then the target as `\??\C:\folder` and as
/// `C:\folder`, both zero-terminated UTF-16.
fn reparse_buffer(target: &str) -> io::Result<Vec<u8>> {
    let substitute: Vec<u16> = format!(r"\??\{target}").encode_utf16().collect();
    let print: Vec<u16> = target.encode_utf16().collect();
    let too_long = || io::Error::new(io::ErrorKind::InvalidInput, "the folder path is too long for a junction");
    let substitute_bytes = u16::try_from(substitute.len() * 2).map_err(|_| too_long())?;
    let print_bytes = u16::try_from(print.len() * 2).map_err(|_| too_long())?;
    // The four name fields (8 bytes) plus both names and their terminators.
    let data_length = 8_u32 + u32::from(substitute_bytes) + 2 + u32::from(print_bytes) + 2;
    let data_length = u16::try_from(data_length).map_err(|_| too_long())?;

    let mut buffer = Vec::with_capacity(usize::from(data_length) + 8);
    buffer.extend_from_slice(&MOUNT_POINT_TAG.to_le_bytes());
    buffer.extend_from_slice(&data_length.to_le_bytes());
    buffer.extend_from_slice(&0_u16.to_le_bytes()); // reserved
    buffer.extend_from_slice(&0_u16.to_le_bytes()); // substitute name offset
    buffer.extend_from_slice(&substitute_bytes.to_le_bytes());
    buffer.extend_from_slice(&(substitute_bytes + 2).to_le_bytes()); // print name offset
    buffer.extend_from_slice(&print_bytes.to_le_bytes());
    for unit in substitute.iter().chain(&[0]).chain(print.iter()).chain(&[0]) {
        buffer.extend_from_slice(&unit.to_le_bytes());
    }
    Ok(buffer)
}

/// Turns the empty folder `link` into a reparse point described by `buffer`.
fn set_reparse_point(link: &Path, buffer: &[u8]) -> io::Result<()> {
    let folder = OpenOptions::new()
        .write(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(link)?;
    let size = u32::try_from(buffer.len())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "junction data too long"))?;
    let mut returned = 0_u32;
    // SAFETY: the handle is a valid open handle to the folder for as long as `folder` lives, and
    // `buffer` is valid for reads of `size` bytes. There is no output buffer and no overlapped I/O.
    let ok = unsafe {
        DeviceIoControl(
            folder.as_raw_handle(),
            FSCTL_SET_REPARSE_POINT,
            buffer.as_ptr().cast(),
            size,
            std::ptr::null_mut(),
            0,
            &mut returned,
            std::ptr::null_mut(),
        )
    };
    if ok == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
}
