//! Core protocol framing, block sizing, and BLAKE3 integrity primitives shared
//! across ShareEngine transport and benchmark crates.

use std::fmt;

/// Default block unit (4 MiB) used for aligned writes, resume bitmaps, and hashing.
pub const DEFAULT_BLOCK_SIZE: usize = 4 * 1024 * 1024;

/// Magic byte identifying a ShareEngine binary data frame (`'S'`).
pub const FRAME_MAGIC: u8 = 0x53;

/// Wire format version for ShareEngine binary frames.
pub const FRAME_VERSION: u8 = 1;

/// Fixed little-endian header length in bytes.
pub const FRAME_HEADER_LEN: usize = 24;

/// Threshold above which multi-threaded `rayon` BLAKE3 hashing beats single-thread overhead.
const PARALLEL_HASH_THRESHOLD: usize = 256 * 1024;

/// Binary frame payload encoding discriminant.
#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameType {
    /// Raw uncompressed file chunk bytes.
    Data = 0x01,
    /// Zstandard-compressed chunk bytes.
    DataZstd = 0x02,
}

impl TryFrom<u8> for FrameType {
    type Error = FrameError;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            0x01 => Ok(Self::Data),
            0x02 => Ok(Self::DataZstd),
            other => Err(FrameError::UnsupportedFrameType(other)),
        }
    }
}

/// Errors returned while decoding a ShareEngine binary frame header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameError {
    /// Input slice is shorter than `FRAME_HEADER_LEN`.
    BufferTooShort { expected: usize, actual: usize },
    /// Magic byte did not match `FRAME_MAGIC`.
    InvalidMagic(u8),
    /// Protocol version did not match `FRAME_VERSION`.
    UnsupportedVersion(u8),
    /// Frame type byte is unknown.
    UnsupportedFrameType(u8),
}

impl fmt::Display for FrameError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::BufferTooShort { expected, actual } => {
                write!(
                    f,
                    "frame buffer too short: expected at least {expected} bytes, got {actual}"
                )
            }
            Self::InvalidMagic(m) => write!(f, "invalid frame magic: 0x{m:02x}"),
            Self::UnsupportedVersion(v) => write!(f, "unsupported frame version: {v}"),
            Self::UnsupportedFrameType(t) => write!(f, "unsupported frame type: 0x{t:02x}"),
        }
    }
}

impl std::error::Error for FrameError {}

/// Little-endian 24-byte header preceding every binary data chunk on the wire.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DataFrameHeader {
    pub frame_type: FrameType,
    pub flags: u8,
    pub transfer_id: u32,
    pub file_index: u32,
    pub offset: u64,
    pub payload_len: u32,
}

impl DataFrameHeader {
    /// Encodes the header into a fixed 24-byte little-endian array.
    #[must_use]
    pub fn to_bytes(self) -> [u8; FRAME_HEADER_LEN] {
        let mut buf = [0u8; FRAME_HEADER_LEN];
        buf[0] = FRAME_MAGIC;
        buf[1] = FRAME_VERSION;
        buf[2] = self.frame_type as u8;
        buf[3] = self.flags;
        buf[4..8].copy_from_slice(&self.transfer_id.to_le_bytes());
        buf[8..12].copy_from_slice(&self.file_index.to_le_bytes());
        buf[12..20].copy_from_slice(&self.offset.to_le_bytes());
        buf[20..24].copy_from_slice(&self.payload_len.to_le_bytes());
        buf
    }

    /// Encodes the header into the first 24 bytes of `dst`.
    pub fn encode_into(self, dst: &mut [u8]) -> Result<(), FrameError> {
        if dst.len() < FRAME_HEADER_LEN {
            return Err(FrameError::BufferTooShort {
                expected: FRAME_HEADER_LEN,
                actual: dst.len(),
            });
        }
        dst[..FRAME_HEADER_LEN].copy_from_slice(&self.to_bytes());
        Ok(())
    }

    /// Decodes a header from the leading 24 bytes of `src`.
    pub fn decode(src: &[u8]) -> Result<Self, FrameError> {
        if src.len() < FRAME_HEADER_LEN {
            return Err(FrameError::BufferTooShort {
                expected: FRAME_HEADER_LEN,
                actual: src.len(),
            });
        }
        if src[0] != FRAME_MAGIC {
            return Err(FrameError::InvalidMagic(src[0]));
        }
        if src[1] != FRAME_VERSION {
            return Err(FrameError::UnsupportedVersion(src[1]));
        }
        let frame_type = FrameType::try_from(src[2])?;
        let flags = src[3];
        let transfer_id = u32::from_le_bytes([src[4], src[5], src[6], src[7]]);
        let file_index = u32::from_le_bytes([src[8], src[9], src[10], src[11]]);
        let offset = u64::from_le_bytes([
            src[12], src[13], src[14], src[15], src[16], src[17], src[18], src[19],
        ]);
        let payload_len = u32::from_le_bytes([src[20], src[21], src[22], src[23]]);

        Ok(Self {
            frame_type,
            flags,
            transfer_id,
            file_index,
            offset,
            payload_len,
        })
    }
}

/// Computes the BLAKE3 digest of a block, using `rayon` parallelism for large blocks.
#[must_use]
pub fn hash_block(data: &[u8]) -> [u8; 32] {
    if data.len() >= PARALLEL_HASH_THRESHOLD {
        let mut hasher = blake3::Hasher::new();
        hasher.update_rayon(data);
        *hasher.finalize().as_bytes()
    } else {
        *blake3::hash(data).as_bytes()
    }
}

/// Computes the file-level integrity hash as `BLAKE3(concat(block_hashes))`.
#[must_use]
pub fn hash_block_hashes(block_hashes: &[[u8; 32]]) -> [u8; 32] {
    let mut hasher = blake3::Hasher::new();
    for h in block_hashes {
        hasher.update(h);
    }
    *hasher.finalize().as_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_roundtrip_and_endianness() {
        let hdr = DataFrameHeader {
            frame_type: FrameType::DataZstd,
            flags: 0x05,
            transfer_id: 0x1122_3344,
            file_index: 7,
            offset: 0x0102_0304_0506_0708,
            payload_len: 262_144,
        };

        let bytes = hdr.to_bytes();
        assert_eq!(bytes[0], 0x53);
        assert_eq!(bytes[1], 1);
        assert_eq!(bytes[2], 0x02);
        assert_eq!(bytes[3], 0x05);
        assert_eq!(&bytes[4..8], &0x1122_3344u32.to_le_bytes());
        assert_eq!(&bytes[12..20], &0x0102_0304_0506_0708u64.to_le_bytes());

        let decoded = DataFrameHeader::decode(&bytes).expect("valid header should decode");
        assert_eq!(decoded, hdr);
    }

    #[test]
    fn frame_rejects_invalid_headers() {
        let mut bytes = DataFrameHeader {
            frame_type: FrameType::Data,
            flags: 0,
            transfer_id: 1,
            file_index: 0,
            offset: 0,
            payload_len: 64,
        }
        .to_bytes();

        assert!(matches!(
            DataFrameHeader::decode(&bytes[..23]),
            Err(FrameError::BufferTooShort {
                expected: 24,
                actual: 23
            })
        ));

        bytes[0] = 0x00;
        assert_eq!(
            DataFrameHeader::decode(&bytes),
            Err(FrameError::InvalidMagic(0))
        );

        bytes[0] = FRAME_MAGIC;
        bytes[1] = 2;
        assert_eq!(
            DataFrameHeader::decode(&bytes),
            Err(FrameError::UnsupportedVersion(2))
        );

        bytes[1] = FRAME_VERSION;
        bytes[2] = 0x7f;
        assert_eq!(
            DataFrameHeader::decode(&bytes),
            Err(FrameError::UnsupportedFrameType(0x7f))
        );
    }

    #[test]
    fn blake3_parallel_matches_single_thread() {
        let data = vec![0xABu8; DEFAULT_BLOCK_SIZE];
        let expected = *blake3::hash(&data).as_bytes();
        assert_eq!(hash_block(&data), expected);

        let h1 = hash_block(&data[..1024]);
        let h2 = hash_block(&data[1024..2048]);
        let mut combined = Vec::with_capacity(64);
        combined.extend_from_slice(&h1);
        combined.extend_from_slice(&h2);
        assert_eq!(
            hash_block_hashes(&[h1, h2]),
            *blake3::hash(&combined).as_bytes()
        );
    }
}
