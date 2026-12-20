#![no_main]

use libfuzzer_sys::fuzz_target;
use se_proto::{
    ClientMessage, ServerMessage, TurboCancelRequest, TurboOpenFolderRequest, TurboRespondRequest,
    TurboSendRequest, TurboSessionRequest, TurboSettingsPatch,
};

fuzz_target!(|data: &[u8]| {
    if data.len() > 64 * 1024 {
        return;
    }
    let _ = serde_json::from_slice::<ClientMessage>(data);
    let _ = serde_json::from_slice::<ServerMessage>(data);
    let _ = serde_json::from_slice::<TurboSessionRequest>(data);
    let _ = serde_json::from_slice::<TurboSendRequest>(data);
    let _ = serde_json::from_slice::<TurboRespondRequest>(data);
    let _ = serde_json::from_slice::<TurboCancelRequest>(data);
    let _ = serde_json::from_slice::<TurboOpenFolderRequest>(data);
    let _ = serde_json::from_slice::<TurboSettingsPatch>(data);
});

