use openmls::{
    credentials::{BasicCredential, CredentialWithKey},
    framing::{MlsMessageIn, MlsMessageOut, ProcessedMessageContent},
    group::{GroupId, MlsGroup, MlsGroupJoinConfig, StagedWelcome},
    key_packages::KeyPackage,
    prelude::{Ciphersuite, SignatureScheme},
};
use openmls_basic_credential::SignatureKeyPair;
use openmls_rust_crypto::OpenMlsRustCrypto;
use openmls_traits::OpenMlsProvider;
use std::collections::HashMap;
use tls_codec::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

const CIPHERSUITE: Ciphersuite =
    Ciphersuite::MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519;
const CHECKPOINT_MAGIC: &[u8; 4] = b"OMCP";
const CHECKPOINT_VERSION: u16 = 1;
const MAX_CHECKPOINT_BYTES: usize = 16 * 1024 * 1024;

#[wasm_bindgen]
pub struct Client {
    provider: OpenMlsRustCrypto,
    signer: SignatureKeyPair,
    credential: CredentialWithKey,
    group: Option<MlsGroup>,
    group_id: Vec<u8>,
    name: Vec<u8>,
}

#[wasm_bindgen]
impl Client {
    #[wasm_bindgen(constructor)]
    pub fn new(name: &str) -> Result<Client, JsError> {
        let provider = OpenMlsRustCrypto::default();
        let signer = SignatureKeyPair::new(SignatureScheme::ED25519)?;
        signer.store(provider.storage())?;
        let credential = CredentialWithKey {
            credential: BasicCredential::new(name.as_bytes().to_vec()).into(),
            signature_key: signer.public().into(),
        };
        Ok(Self { provider, signer, credential, group: None, group_id: Vec::new(), name: name.as_bytes().to_vec() })
    }

    pub fn restore(checkpoint: &[u8]) -> Result<Client, JsError> {
        let (group_id, name, public_key, values) = decode_checkpoint(checkpoint)?;
        let provider = OpenMlsRustCrypto::default();
        {
            let mut storage = provider.storage().values.write()
                .map_err(|_| JsError::new("provider storage lock poisoned"))?;
            *storage = values;
        }
        let signer = SignatureKeyPair::read(provider.storage(), &public_key, SignatureScheme::ED25519)
            .ok_or_else(|| JsError::new("checkpoint signer missing"))?;
        let credential = CredentialWithKey {
            credential: BasicCredential::new(name.clone()).into(),
            signature_key: signer.public().into(),
        };
        let group_id = GroupId::from_slice(&group_id);
        let group = MlsGroup::load(provider.storage(), &group_id)?
            .ok_or_else(|| JsError::new("checkpoint group missing"))?;
        Ok(Self { provider, signer, credential, group: Some(group), group_id: group_id.as_slice().to_vec(), name })
    }

    pub fn checkpoint(&self) -> Result<Vec<u8>, JsError> {
        let group = self.group()?;
        let values = self.provider.storage().values.read()
            .map_err(|_| JsError::new("provider storage lock poisoned"))?;
        encode_checkpoint(&self.group_id, &self.name, self.signer.public(), &values)
    }

    pub fn send_checkpointed(&mut self, message: &[u8]) -> Result<DurableOutbound, JsError> {
        let packet = self.send(message)?;
        Ok(DurableOutbound { packet, checkpoint: self.checkpoint()? })
    }

    pub fn receive_checkpointed(&mut self, packet: &[u8]) -> Result<DurableReceive, JsError> {
        let plaintext = self.receive(packet)?;
        Ok(DurableReceive { plaintext, checkpoint: self.checkpoint()? })
    }

    pub fn key_package(&self) -> Result<Vec<u8>, JsError> {
        let kp = KeyPackage::builder().build(
            CIPHERSUITE,
            &self.provider,
            &self.signer,
            self.credential.clone(),
        )?;
        Ok(kp.key_package().tls_serialize_detached()?)
    }

    pub fn inspect_key_package(&self, key_package: &[u8]) -> Result<ValidatedKeyPackage, JsError> {
        let kp = validated_key_package(&self.provider, key_package)?;
        Ok(ValidatedKeyPackage {
            identity: kp.leaf_node().credential().serialized_content().to_vec(),
            signature_key: kp.leaf_node().signature_key().as_slice().to_vec(),
        })
    }

    pub fn create_group(&mut self, group_id: &str) -> Result<(), JsError> {
        self.group_id = group_id.as_bytes().to_vec();
        self.group = Some(
            MlsGroup::builder()
                .ciphersuite(CIPHERSUITE)
                .with_group_id(GroupId::from_slice(group_id.as_bytes()))
                .build(&self.provider, &self.signer, self.credential.clone())?,
        );
        Ok(())
    }

    pub fn add_member(&mut self, key_package: &[u8]) -> Result<Packet, JsError> {
        let kp = validated_key_package(&self.provider, key_package)?;
        let provider = &self.provider;
        let signer = &self.signer;
        let group = self.group.as_mut().ok_or_else(|| JsError::new("client has no group"))?;
        let (commit, welcome, _) = group.add_members(provider, signer, std::slice::from_ref(&kp))?;
        let commit = bytes(&commit)?;
        group.merge_pending_commit(provider)?;
        let tree = group.export_ratchet_tree().tls_serialize_detached()?;
        Ok(Packet { commit, welcome: bytes(&welcome)?, tree })
    }

    pub fn join(&mut self, welcome: &[u8], tree: &[u8]) -> Result<(), JsError> {
        let mut welcome_bytes = welcome;
        let welcome = match MlsMessageIn::tls_deserialize(&mut welcome_bytes)?.extract() {
            openmls::framing::MlsMessageBodyIn::Welcome(welcome) => welcome,
            _ => return Err(JsError::new("expected Welcome")),
        };
        let mut tree_bytes = tree;
        let tree = openmls::treesync::RatchetTreeIn::tls_deserialize(&mut tree_bytes)?;
        self.group = Some(StagedWelcome::new_from_welcome(
            &self.provider,
            &MlsGroupJoinConfig::default(),
            welcome,
            Some(tree),
        )?.into_group(&self.provider)?);
        self.group_id = self.group()?.group_id().as_slice().to_vec();
        Ok(())
    }

    pub fn apply_commit(&mut self, packet: &[u8]) -> Result<(), JsError> {
        let processed = self.process(packet)?;
        match processed.into_content() {
            ProcessedMessageContent::StagedCommitMessage(commit) => {
                let provider = &self.provider;
                let group = self.group.as_mut().ok_or_else(|| JsError::new("client has no group"))?;
                group.merge_staged_commit(provider, *commit)?;
                Ok(())
            }
            _ => Err(JsError::new("expected MLS commit")),
        }
    }

    pub fn remove_member(&mut self, identity: &str) -> Result<Vec<u8>, JsError> {
        let index = self.group()?.members()
            .find(|m| m.credential.serialized_content() == identity.as_bytes())
            .map(|member| member.index)
            .ok_or_else(|| JsError::new("member not found"))?;
        let provider = &self.provider;
        let signer = &self.signer;
        let group = self.group.as_mut().ok_or_else(|| JsError::new("client has no group"))?;
        let (commit, _, _) = group.remove_members(provider, signer, &[index])?;
        let serialized = bytes(&commit)?;
        group.merge_pending_commit(provider)?;
        Ok(serialized)
    }

    pub fn send(&mut self, message: &[u8]) -> Result<Vec<u8>, JsError> {
        let provider = &self.provider;
        let signer = &self.signer;
        let group = self.group.as_mut().ok_or_else(|| JsError::new("client has no group"))?;
        let commit = group.create_message(provider, signer, message)?;
        bytes(&commit)
    }

    pub fn receive(&mut self, packet: &[u8]) -> Result<Vec<u8>, JsError> {
        match self.process(packet)?.into_content() {
            ProcessedMessageContent::ApplicationMessage(message) => Ok(message.into_bytes()),
            _ => Err(JsError::new("expected MLS application message")),
        }
    }

    pub fn epoch(&self) -> u64 { self.group.as_ref().map_or(0, |g| g.epoch().as_u64()) }
}

#[wasm_bindgen]
pub struct ValidatedKeyPackage {
    identity: Vec<u8>,
    signature_key: Vec<u8>,
}

#[wasm_bindgen]
impl ValidatedKeyPackage {
    #[wasm_bindgen(getter)]
    pub fn identity(&self) -> Vec<u8> { self.identity.clone() }

    #[wasm_bindgen(getter, js_name = signatureKey)]
    pub fn signature_key(&self) -> Vec<u8> { self.signature_key.clone() }
}

fn validated_key_package(provider: &OpenMlsRustCrypto, bytes: &[u8]) -> Result<KeyPackage, JsError> {
    let mut input = bytes;
    let key_package = openmls::key_packages::KeyPackageIn::tls_deserialize(&mut input)?;
    if !input.is_empty() { return Err(JsError::new("trailing key package bytes")); }
    Ok(key_package.validate(provider.crypto(), openmls::prelude::ProtocolVersion::Mls10)?)
}

#[wasm_bindgen]
pub struct Packet { commit: Vec<u8>, welcome: Vec<u8>, tree: Vec<u8> }

#[wasm_bindgen]
pub struct DurableOutbound { packet: Vec<u8>, checkpoint: Vec<u8> }

#[wasm_bindgen]
impl DurableOutbound {
    #[wasm_bindgen(getter)] pub fn packet(&self) -> Vec<u8> { self.packet.clone() }
    #[wasm_bindgen(getter)] pub fn checkpoint(&self) -> Vec<u8> { self.checkpoint.clone() }
}

#[wasm_bindgen]
pub struct DurableReceive { plaintext: Vec<u8>, checkpoint: Vec<u8> }

#[wasm_bindgen]
impl DurableReceive {
    #[wasm_bindgen(getter)] pub fn plaintext(&self) -> Vec<u8> { self.plaintext.clone() }
    #[wasm_bindgen(getter)] pub fn checkpoint(&self) -> Vec<u8> { self.checkpoint.clone() }
}

#[wasm_bindgen]
impl Packet {
    #[wasm_bindgen(getter)] pub fn commit(&self) -> Vec<u8> { self.commit.clone() }
    #[wasm_bindgen(getter)] pub fn welcome(&self) -> Vec<u8> { self.welcome.clone() }
    #[wasm_bindgen(getter)] pub fn tree(&self) -> Vec<u8> { self.tree.clone() }
}

impl Client {
    fn group(&self) -> Result<&MlsGroup, JsError> {
        self.group.as_ref().ok_or_else(|| JsError::new("client has no group"))
    }
    fn process(&mut self, packet: &[u8]) -> Result<openmls::framing::ProcessedMessage, JsError> {
        let mut input = packet;
        let message = MlsMessageIn::tls_deserialize(&mut input)?
            .try_into_protocol_message()
            .map_err(|e| JsError::new(&format!("not a protocol message: {e:?}")))?;
        let provider = &self.provider;
        let group = self.group.as_mut().ok_or_else(|| JsError::new("client has no group"))?;
        Ok(group.process_message(provider, message)?)
    }
}

fn bytes(message: &MlsMessageOut) -> Result<Vec<u8>, JsError> {
    Ok(message.tls_serialize_detached()?)
}

fn encode_checkpoint(
    group_id: &[u8],
    name: &[u8],
    public_key: &[u8],
    values: &HashMap<Vec<u8>, Vec<u8>>,
) -> Result<Vec<u8>, JsError> {
    if group_id.is_empty() || group_id.len() > 256 || name.is_empty() || name.len() > 64
        || public_key.len() != 32 || values.len() > 10_000
    {
        return Err(JsError::new("checkpoint fields out of bounds"));
    }
    let mut entries: Vec<_> = values.iter().collect();
    entries.sort_by(|a, b| a.0.cmp(b.0));
    let mut out = Vec::new();
    out.extend_from_slice(CHECKPOINT_MAGIC);
    out.extend_from_slice(&CHECKPOINT_VERSION.to_be_bytes());
    out.extend_from_slice(&(group_id.len() as u16).to_be_bytes());
    out.extend_from_slice(&(name.len() as u16).to_be_bytes());
    out.extend_from_slice(&(public_key.len() as u16).to_be_bytes());
    out.extend_from_slice(&(entries.len() as u32).to_be_bytes());
    out.extend_from_slice(group_id);
    out.extend_from_slice(name);
    out.extend_from_slice(public_key);
    for (key, value) in entries {
        if key.len() > 4096 || value.len() > 1024 * 1024 {
            return Err(JsError::new("checkpoint entry out of bounds"));
        }
        out.extend_from_slice(&(key.len() as u32).to_be_bytes());
        out.extend_from_slice(&(value.len() as u32).to_be_bytes());
        out.extend_from_slice(key);
        out.extend_from_slice(value);
        if out.len() > MAX_CHECKPOINT_BYTES {
            return Err(JsError::new("checkpoint too large"));
        }
    }
    Ok(out)
}

fn decode_checkpoint(data: &[u8]) -> Result<(Vec<u8>, Vec<u8>, Vec<u8>, HashMap<Vec<u8>, Vec<u8>>), JsError> {
    if data.len() > MAX_CHECKPOINT_BYTES { return Err(JsError::new("checkpoint too large")); }
    let mut cursor = 0;
    if take(data, &mut cursor, 4)? != CHECKPOINT_MAGIC { return Err(JsError::new("invalid checkpoint magic")); }
    if read_u16(data, &mut cursor)? != CHECKPOINT_VERSION { return Err(JsError::new("unsupported checkpoint version")); }
    let group_len = read_u16(data, &mut cursor)? as usize;
    let name_len = read_u16(data, &mut cursor)? as usize;
    let public_len = read_u16(data, &mut cursor)? as usize;
    let count = read_u32(data, &mut cursor)? as usize;
    if group_len == 0 || group_len > 256 || name_len == 0 || name_len > 64
        || public_len != 32 || count > 10_000
    { return Err(JsError::new("checkpoint header out of bounds")); }
    let group_id = take(data, &mut cursor, group_len)?.to_vec();
    let name = take(data, &mut cursor, name_len)?.to_vec();
    let public_key = take(data, &mut cursor, public_len)?.to_vec();
    let mut values = HashMap::with_capacity(count);
    for _ in 0..count {
        let key_len = read_u32(data, &mut cursor)? as usize;
        let value_len = read_u32(data, &mut cursor)? as usize;
        if key_len > 4096 || value_len > 1024 * 1024 { return Err(JsError::new("checkpoint entry out of bounds")); }
        let key = take(data, &mut cursor, key_len)?.to_vec();
        let value = take(data, &mut cursor, value_len)?.to_vec();
        if values.insert(key, value).is_some() { return Err(JsError::new("duplicate checkpoint key")); }
    }
    if cursor != data.len() { return Err(JsError::new("trailing checkpoint data")); }
    Ok((group_id, name, public_key, values))
}

fn take<'a>(data: &'a [u8], cursor: &mut usize, len: usize) -> Result<&'a [u8], JsError> {
    let end = cursor.checked_add(len).ok_or_else(|| JsError::new("checkpoint length overflow"))?;
    let bytes = data.get(*cursor..end).ok_or_else(|| JsError::new("truncated checkpoint"))?;
    *cursor = end;
    Ok(bytes)
}

fn read_u16(data: &[u8], cursor: &mut usize) -> Result<u16, JsError> {
    Ok(u16::from_be_bytes(take(data, cursor, 2)?.try_into().map_err(|_| JsError::new("truncated checkpoint"))?))
}

fn read_u32(data: &[u8], cursor: &mut usize) -> Result<u32, JsError> {
    Ok(u32::from_be_bytes(take(data, cursor, 4)?.try_into().map_err(|_| JsError::new("truncated checkpoint"))?))
}

#[cfg(all(feature = "bench-alloc", target_arch = "wasm32"))]
mod bench_alloc {
    use core::sync::atomic::{AtomicUsize, Ordering};
    use std::alloc::{GlobalAlloc, Layout, System};

    static CURRENT_BYTES: AtomicUsize = AtomicUsize::new(0);
    static PEAK_BYTES: AtomicUsize = AtomicUsize::new(0);

    pub struct CountingSystem;

    fn account_alloc(size: usize) {
        let current = CURRENT_BYTES.fetch_add(size, Ordering::Relaxed).saturating_add(size);
        let mut peak = PEAK_BYTES.load(Ordering::Relaxed);
        while current > peak {
            match PEAK_BYTES.compare_exchange_weak(peak, current, Ordering::Relaxed, Ordering::Relaxed) {
                Ok(_) => break,
                Err(actual) => peak = actual,
            }
        }
    }

    unsafe impl GlobalAlloc for CountingSystem {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            let pointer = unsafe { System.alloc(layout) };
            if !pointer.is_null() { account_alloc(layout.size()); }
            pointer
        }

        unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
            let pointer = unsafe { System.alloc_zeroed(layout) };
            if !pointer.is_null() { account_alloc(layout.size()); }
            pointer
        }

        unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
            unsafe { System.dealloc(pointer, layout); }
            CURRENT_BYTES.fetch_sub(layout.size(), Ordering::Relaxed);
        }

        unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
            let replacement = unsafe { System.realloc(pointer, layout, new_size) };
            if !replacement.is_null() {
                if new_size > layout.size() {
                    account_alloc(new_size - layout.size());
                } else {
                    CURRENT_BYTES.fetch_sub(layout.size() - new_size, Ordering::Relaxed);
                }
            }
            replacement
        }
    }

    #[global_allocator]
    static ALLOCATOR: CountingSystem = CountingSystem;

    pub fn current_bytes() -> usize { CURRENT_BYTES.load(Ordering::Relaxed) }

    pub fn peak_bytes() -> usize { PEAK_BYTES.load(Ordering::Relaxed) }

    pub fn reset_peak() { PEAK_BYTES.store(current_bytes(), Ordering::Relaxed); }
}

#[cfg(all(feature = "bench-alloc", target_arch = "wasm32"))]
#[wasm_bindgen(js_name = resetAllocationPeak)]
pub fn reset_allocation_peak() {
    bench_alloc::reset_peak();
}

#[cfg(all(feature = "bench-alloc", target_arch = "wasm32"))]
#[wasm_bindgen(js_name = allocationCurrentBytes)]
pub fn allocation_current_bytes() -> u32 {
    bench_alloc::current_bytes() as u32
}

#[cfg(all(feature = "bench-alloc", target_arch = "wasm32"))]
#[wasm_bindgen(js_name = allocationPeakBytes)]
pub fn allocation_peak_bytes() -> u32 {
    bench_alloc::peak_bytes() as u32
}
