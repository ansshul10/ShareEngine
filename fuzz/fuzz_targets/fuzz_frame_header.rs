#![no_main]

use libfuzzer_sys::fuzz_target;
use se_core::DataFrameHeader;

fuzz_target!(|data: &[u8]| {
    if let Ok(hdr) = DataFrameHeader::decode(data) {
        let reencoded = hdr.to_bytes();
        let roundtrip = DataFrameHeader::decode(&reencoded).expect("re-encoded header must decode");
        assert_eq!(roundtrip, hdr);
    }
});

