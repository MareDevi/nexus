use windows_sys::Win32::{
    Foundation::{ERROR_NOT_FOUND, GetLastError},
    Security::Credentials::*,
};

fn target(key: &str) -> Option<Vec<u16>> {
    if key.contains('\0') || key.is_empty() {
        return None;
    }
    Some(
        format!("moe.maredevi.nexus/{key}\0")
            .encode_utf16()
            .collect(),
    )
}

pub(super) fn store_via_os_keyring(key: &str, value: &str) -> bool {
    let Some(mut name) = target(key) else {
        return false;
    };
    if value.len() > CRED_MAX_CREDENTIAL_BLOB_SIZE as usize {
        return false;
    }
    let credential = CREDENTIALW {
        Type: CRED_TYPE_GENERIC,
        TargetName: name.as_mut_ptr(),
        Persist: CRED_PERSIST_LOCAL_MACHINE,
        CredentialBlobSize: value.len() as u32,
        CredentialBlob: value.as_ptr().cast_mut(),
        ..Default::default()
    };
    // CredWriteW copies the input buffers during this call.
    unsafe { CredWriteW(&credential, 0) != 0 }
}

pub(super) fn lookup_via_os_keyring(key: &str) -> Option<String> {
    let name = target(key)?;
    let mut ptr = std::ptr::null_mut();
    // CredReadW returns one allocation containing both the record and blob.
    unsafe {
        if CredReadW(name.as_ptr(), CRED_TYPE_GENERIC, 0, &mut ptr) == 0 {
            return None;
        }
        let record = &*ptr;
        let value = if record.CredentialBlobSize == 0 {
            Some(String::new())
        } else if record.CredentialBlob.is_null() {
            None
        } else {
            let bytes = std::slice::from_raw_parts(
                record.CredentialBlob,
                record.CredentialBlobSize as usize,
            );
            std::str::from_utf8(bytes).ok().map(str::to_owned)
        };
        CredFree(ptr.cast());
        value
    }
}

pub(super) fn clear_via_os_keyring(key: &str) -> bool {
    let Some(name) = target(key) else {
        return false;
    };
    unsafe {
        CredDeleteW(name.as_ptr(), CRED_TYPE_GENERIC, 0) != 0 || GetLastError() == ERROR_NOT_FOUND
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_truncated_targets_and_oversized_values_without_touching_the_vault() {
        assert!(target("cred:key\0other").is_none());
        assert_eq!(target("凭据").unwrap().last(), Some(&0));
        assert!(!store_via_os_keyring(
            "cred:test",
            &"a".repeat(CRED_MAX_CREDENTIAL_BLOB_SIZE as usize + 1)
        ));
    }
}
