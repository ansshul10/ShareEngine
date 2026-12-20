//! Pure-Rust BLAKE3 WebAssembly kernel compiled to `wasm32-unknown-unknown`.
//! Provides a compact C-ABI without JS glue so Web Workers can load `.wasm`
//! directly under strict CSP (`default-src 'self'; script-src 'self' 'wasm-unsafe-eval'`).

use core::slice;
use std::alloc::{Layout, alloc, dealloc};

/// Allocates `len` bytes inside linear WASM memory aligned to 8 bytes.
/// Returns null if `len == 0` or allocation fails.
#[unsafe(no_mangle)]
pub extern "C" fn se_alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return core::ptr::null_mut();
    }
    let Ok(layout) = Layout::from_size_align(len, 8) else {
        return core::ptr::null_mut();
    };
    // SAFETY: `len > 0` and alignment is a valid power of two.
    unsafe { alloc(layout) }
}

/// Frees a buffer previously allocated by [`se_alloc`] with the exact `len`.
///
/// # Safety
/// `ptr` must have been returned by [`se_alloc(len)`] and not yet freed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn se_dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len, 8) {
        // SAFETY: Caller guarantees `ptr` came from `se_alloc(len)` with alignment 8.
        unsafe { dealloc(ptr, layout) };
    }
}

/// Computes `BLAKE3(input[..input_len])` into `out_ptr[..32]`.
/// Returns `0` on success, `1` if `out_ptr` is null or `input_len > 0 && input_ptr.is_null()`.
///
/// # Safety
/// `input_ptr` must be valid for reads of `input_len` bytes when `input_len > 0`,
/// and `out_ptr` must be valid for writes of 32 bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn se_blake3_hash(
    input_ptr: *const u8,
    input_len: usize,
    out_ptr: *mut u8,
) -> u32 {
    if out_ptr.is_null() || (input_len > 0 && input_ptr.is_null()) {
        return 1;
    }
    let data = if input_len == 0 {
        &[]
    } else {
        // SAFETY: Caller guarantees `input_ptr` covers `input_len` contiguous bytes.
        unsafe { slice::from_raw_parts(input_ptr, input_len) }
    };
    let digest = blake3::hash(data);
    // SAFETY: Caller guarantees `out_ptr` can receive 32 bytes.
    let out = unsafe { slice::from_raw_parts_mut(out_ptr, 32) };
    out.copy_from_slice(digest.as_bytes());
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wasm_kernel_hashes_empty_and_block_inputs() {
        let mut out = [0u8; 32];
        // SAFETY: Valid slice pointers for empty input and 32-byte digest output.
        let rc = unsafe { se_blake3_hash(core::ptr::null(), 0, out.as_mut_ptr()) };
        assert_eq!(rc, 0);
        assert_eq!(&out, blake3::hash(b"").as_bytes());

        let buf = vec![0x5Au8; 4 * 1024 * 1024];
        let ptr = se_alloc(buf.len());
        assert!(!ptr.is_null());
        // SAFETY: `ptr` holds `buf.len()` bytes allocated above.
        unsafe {
            core::ptr::copy_nonoverlapping(buf.as_ptr(), ptr, buf.len());
            assert_eq!(se_blake3_hash(ptr, buf.len(), out.as_mut_ptr()), 0);
            se_dealloc(ptr, buf.len());
        }
        assert_eq!(&out, blake3::hash(&buf).as_bytes());
    }
}
