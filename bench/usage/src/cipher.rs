#[cfg(all(windows, target_arch = "x86_64"))]
pub(crate) use native::{initialize, pages, Db};

#[cfg(not(all(windows, target_arch = "x86_64")))]
pub(crate) enum Db {}

#[cfg(not(all(windows, target_arch = "x86_64")))]
impl Db {
    pub(crate) fn encrypted(_: &std::path::Path, _: bool) -> std::io::Result<Self> {
        Err(std::io::ErrorKind::Unsupported.into())
    }

    pub(crate) fn owned_image(_: Vec<u8>) -> std::io::Result<Self> {
        Err(std::io::ErrorKind::Unsupported.into())
    }

    pub(crate) fn each(
        &self,
        _: &str,
        _: &[&str],
        _: impl FnMut(serde_json::Value) -> std::io::Result<()>,
    ) -> std::io::Result<()> {
        match *self {}
    }

    pub(crate) fn exec(&self, _: &str) -> std::io::Result<()> {
        match *self {}
    }

    pub(crate) fn query(&self, _: &str, _: &[&str]) -> std::io::Result<Vec<serde_json::Value>> {
        match *self {}
    }

    pub(crate) fn run(&self, _: &str, _: &[&str]) -> std::io::Result<()> {
        match *self {}
    }
}

#[cfg(all(windows, target_arch = "x86_64"))]
mod native {
    use libloading::os::windows::{Library, LOAD_LIBRARY_SEARCH_SYSTEM32};
    use serde_json::{Map, Value};
    use sha2::{Digest, Sha256};
    use std::{
        ffi::{c_char, c_void, CStr, CString},
        fs::{self, File, OpenOptions},
        io::{self, ErrorKind, Read, Write},
        os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle},
        path::{Path, PathBuf},
        ptr::{null, null_mut},
        slice, str,
        sync::LazyLock,
    };
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            BCryptGenRandom, CryptProtectData, CryptUnprotectData, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        },
        Storage::FileSystem::{
            GetFileInformationByHandle, MoveFileExW, BY_HANDLE_FILE_INFORMATION,
            FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
            FILE_SHARE_WRITE, MOVEFILE_WRITE_THROUGH,
        },
    };
    use zeroize::{Zeroize, Zeroizing};

    pub(crate) mod pages;
    static LIBRARY_PATH: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

    pub(crate) fn initialize(path: PathBuf) -> io::Result<()> {
        if !path.is_absolute() || LIBRARY_PATH.get_or_init(|| path.clone()) != &path {
            return Err(INVALID.into());
        }
        api().map(|_| ())
    }

    const INVALID: ErrorKind = ErrorKind::InvalidData;
    const SQLITE_HEADER: &[u8] = b"SQLite format 3\0";
    const DIGEST: &str = "895c0f5203352446f159d7780021b69b280dec6347c434c7a643ad6b7d0d883b";
    const MAX_ENVELOPE: u64 = 16_384;

    fn runtime_path() -> io::Result<PathBuf> {
        if let Some(path) = LIBRARY_PATH.get() {
            return Ok(path.clone());
        }
        #[cfg(test)]
        if let Some(file) = option_env!("AGENTMETER_TEST_DLL") {
            let path = PathBuf::from(file);
            if !path.is_absolute() {
                return Err(ErrorKind::InvalidInput.into());
            }
            return Ok(path);
        }
        Ok(std::env::current_exe()?.with_file_name("e_sqlcipher.dll"))
    }

    // Keep the checked handle open until the loader or SQLite has opened the same file.
    fn checked_file(path: &Path, share: u32) -> io::Result<File> {
        let file = OpenOptions::new()
            .read(true)
            .share_mode(share)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: the handle and destination are live for this synchronous call.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
            return Err(io::Error::last_os_error());
        }
        if info.nNumberOfLinks != 1 || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(INVALID.into());
        }
        Ok(file)
    }

    fn load_library() -> io::Result<Library> {
        let path = runtime_path()?;
        let mut file = checked_file(&path, FILE_SHARE_READ)?;
        let mut digest = Sha256::new();
        io::copy(&mut file, &mut digest)?;
        if format!("{:x}", digest.finalize()) != DIGEST {
            return Err(INVALID.into());
        }
        // SAFETY: pinned DLL at an absolute path, locked against replacement during load.
        unsafe { Library::load_with_flags(path, LOAD_LIBRARY_SEARCH_SYSTEM32) }
            .map_err(|_| INVALID.into())
    }

    type Connection = *mut c_void;
    type Statement = *mut c_void;
    type Callback =
        unsafe extern "C" fn(*mut c_void, i32, *mut *mut c_char, *mut *mut c_char) -> i32;
    type Destructor = unsafe extern "C" fn(*mut c_void);

    macro_rules! sqlite_api {
        ($($name:ident($($arg:ty),*) -> $result:ty;)*) => {
            struct Api {
                $($name: unsafe extern "C" fn($($arg),*) -> $result,)*
                _library: Library,
            }
            impl Api {
                fn load() -> io::Result<Self> {
                    let library = load_library()?;
                    // SAFETY: the signatures below match the pinned x64 SQLite C ABI.
                    // The process-wide API keeps the DLL loaded for every function pointer.
                    unsafe {
                        Ok(Self {
                            $($name: *library.get::<unsafe extern "C" fn($($arg),*) -> $result>(
                                concat!("sqlite3_", stringify!($name), "\0").as_bytes(),
                            )
                                .map_err(|_| INVALID)?,)*
                            _library: library,
                        })
                    }
                }
            }
        };
    }

    sqlite_api! {
        open_v2(*const c_char, *mut Connection, i32, *const c_char) -> i32;
        close_v2(Connection) -> i32;
        errmsg(Connection) -> *const c_char;
        db_readonly(Connection, *const c_char) -> i32;
        key(Connection, *const c_void, i32) -> i32;
        deserialize(Connection, *const c_char, *mut u8, i64, i64, u32) -> i32;
        limit(Connection, i32, i32) -> i32;
        exec(Connection, *const c_char, Option<Callback>, *mut c_void, *mut *mut c_char) -> i32;
        prepare_v2(Connection, *const c_char, i32, *mut Statement, *mut *const c_char) -> i32;
        bind_parameter_count(Statement) -> i32;
        bind_text(Statement, i32, *const c_char, i32, Option<Destructor>) -> i32;
        step(Statement) -> i32;
        finalize(Statement) -> i32;
        column_count(Statement) -> i32;
        column_name(Statement, i32) -> *const c_char;
        column_type(Statement, i32) -> i32;
        column_int64(Statement, i32) -> i64;
        column_double(Statement, i32) -> f64;
        column_text(Statement, i32) -> *const u8;
        column_blob(Statement, i32) -> *const c_void;
        column_bytes(Statement, i32) -> i32;
    }

    static API: LazyLock<io::Result<Api>> = LazyLock::new(Api::load);

    fn api() -> io::Result<&'static Api> {
        API.as_ref().map_err(|error| error.kind().into())
    }

    fn check(status: i32) -> io::Result<()> {
        match status {
            0 => Ok(()),
            5 | 6 | 10 | 14 => Err(ErrorKind::WouldBlock.into()),
            8 => Err(ErrorKind::PermissionDenied.into()),
            _ => Err(INVALID.into()),
        }
    }

    struct Protected(CRYPT_INTEGER_BLOB);

    impl Protected {
        fn transform(data: &[u8], protect: bool) -> io::Result<Self> {
            let input = CRYPT_INTEGER_BLOB {
                cbData: data.len().try_into().map_err(|_| INVALID)?,
                pbData: data.as_ptr().cast_mut(),
            };
            let mut out = CRYPT_INTEGER_BLOB::default();
            // SAFETY: DPAPI treats the borrowed input as read-only and allocates its own
            // result. Null entropy and no machine flag match AgentMeter's CurrentUser key.
            let ok = unsafe {
                if protect {
                    CryptProtectData(
                        &input,
                        null(),
                        null(),
                        null(),
                        null(),
                        CRYPTPROTECT_UI_FORBIDDEN,
                        &mut out,
                    )
                } else {
                    CryptUnprotectData(
                        &input,
                        null_mut(),
                        null(),
                        null(),
                        null(),
                        CRYPTPROTECT_UI_FORBIDDEN,
                        &mut out,
                    )
                }
            };
            if ok == 0 || out.pbData.is_null() {
                return Err(INVALID.into());
            }
            Ok(Self(out))
        }

        fn bytes(&self) -> &[u8] {
            // SAFETY: a successful transform owns this allocation until Drop.
            unsafe { slice::from_raw_parts(self.0.pbData, self.0.cbData as usize) }
        }
    }

    impl Drop for Protected {
        fn drop(&mut self) {
            // SAFETY: this is the sole owner of the DPAPI allocation.
            unsafe {
                slice::from_raw_parts_mut(self.0.pbData, self.0.cbData as usize).zeroize();
                LocalFree(self.0.pbData.cast());
            }
        }
    }

    fn random(bytes: &mut [u8]) -> io::Result<()> {
        let len = bytes.len().try_into().map_err(|_| INVALID)?;
        // SAFETY: the system RNG fills the specified writable slice synchronously.
        if unsafe {
            BCryptGenRandom(
                null_mut(),
                bytes.as_mut_ptr(),
                len,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        } < 0
        {
            return Err(io::Error::other("System random source unavailable"));
        }
        Ok(())
    }

    fn encode_key(secret: &[u8], raw: &mut [u8; 67]) -> io::Result<()> {
        const HEX: &[u8] = b"0123456789abcdef";
        if secret.len() != 32 {
            return Err(INVALID.into());
        }
        raw[..2].copy_from_slice(b"x'");
        for (dst, &byte) in raw[2..66].chunks_exact_mut(2).zip(secret) {
            dst[0] = HEX[(byte >> 4) as usize];
            dst[1] = HEX[(byte & 15) as usize];
        }
        raw[66] = b'\'';
        Ok(())
    }

    fn suffix(path: &Path, ending: &str) -> PathBuf {
        let mut name = path.as_os_str().to_owned();
        name.push(ending);
        name.into()
    }

    fn publish_key(path: &Path, envelope: &[u8]) -> io::Result<()> {
        let mut nonce = [0; 16];
        random(&mut nonce)?;
        let temp = path.with_file_name(format!("{:032x}.key", u128::from_le_bytes(nonce)));
        let mut file = File::create_new(&temp)?;
        let result = file.write_all(envelope).and_then(|_| file.sync_all());
        drop(file);
        let result = result.and_then(|_| {
            let wide = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
            let from = wide(&temp);
            let to = wide(path);
            // SAFETY: both paths are terminated and live. Omit REPLACE_EXISTING so
            // concurrent creators cannot replace a key after its database was opened.
            if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_WRITE_THROUGH) } == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
        if result.is_err() {
            let _ = fs::remove_file(temp);
        }
        result
    }

    fn load_key(path: &Path, allow_new: bool, raw: &mut [u8; 67]) -> io::Result<()> {
        let path = suffix(path, ".key");
        match checked_file(&path, FILE_SHARE_READ) {
            Ok(mut file) => {
                let size = file.metadata()?.len();
                if !(1..=MAX_ENVELOPE).contains(&size) {
                    return Err(INVALID.into());
                }
                let mut envelope = vec![0; size as usize];
                file.read_exact(&mut envelope)?;
                let secret = Protected::transform(&envelope, false)?;
                encode_key(secret.bytes(), raw)
            }
            Err(e) if allow_new && e.kind() == ErrorKind::NotFound => {
                let mut secret = Zeroizing::new([0; 32]);
                random(&mut secret[..])?;
                let envelope = Protected::transform(&secret[..], true)?;
                publish_key(&path, envelope.bytes())?;
                encode_key(&secret[..], raw)
            }
            Err(e) => Err(e),
        }
    }

    pub(crate) struct Db {
        api: &'static Api,
        handle: Connection,
        // SQLITE_DESERIALIZE_READONLY borrows this allocation until close_v2.
        image: Zeroizing<Vec<u8>>,
    }

    impl Drop for Db {
        fn drop(&mut self) {
            // SAFETY: no statement can outlive its connection, including on errors.
            unsafe { (self.api.close_v2)(self.handle) };
        }
    }

    impl Db {
        fn open(api: &'static Api, path: &CStr, flags: i32) -> io::Result<Self> {
            let mut handle = null_mut();
            // SAFETY: SQLite receives a terminated filename and a writable output pointer.
            let status = unsafe { (api.open_v2)(path.as_ptr(), &mut handle, flags, null()) };
            let db = Self {
                api,
                handle,
                image: Zeroizing::new(Vec::new()),
            };
            check(status)?; // close_v2 also accepts a null or failed open handle.
            Ok(db)
        }

        fn configure(&self, readonly: bool) -> io::Result<()> {
            // SAFETY: live connection. Disable ATTACH after any in-memory deserialize.
            unsafe { (self.api.limit)(self.handle, 7, 0) }; // SQLITE_LIMIT_ATTACHED
            self.exec("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-8192; PRAGMA mmap_size=0; PRAGMA busy_timeout=3000")?;
            if readonly {
                self.exec("PRAGMA query_only=ON")?;
            }
            // Force the first page read now, so a bad key fails at open.
            self.exec("SELECT count(*) FROM sqlite_schema")
        }

        pub(crate) fn encrypted(path: &Path, create: bool) -> io::Result<Self> {
            let api = api()?;
            let path = std::path::absolute(path)?;
            let filename = CString::new(path.to_str().ok_or(INVALID)?).map_err(|_| INVALID)?;
            let share = FILE_SHARE_READ | FILE_SHARE_WRITE;
            let existing = match checked_file(&path, share) {
                Ok(mut file) => {
                    let mut header = [0; 16];
                    file.read_exact(&mut header)?;
                    if header.as_slice() == SQLITE_HEADER {
                        return Err(INVALID.into());
                    }
                    Some(file)
                }
                Err(e) if create && e.kind() == ErrorKind::NotFound => None,
                Err(e) => return Err(e),
            };
            for ending in ["-wal", "-shm", "-journal"] {
                match checked_file(&suffix(&path, ending), share) {
                    Ok(_) if existing.is_none() => return Err(INVALID.into()),
                    Ok(_) => (),
                    Err(e) if e.kind() == ErrorKind::NotFound => (),
                    Err(e) => return Err(e),
                }
            }
            let fresh = existing.is_none();
            let mut raw = Zeroizing::new([0; 67]);
            load_key(&path, fresh, &mut raw)?;
            let _guard = match existing {
                Some(file) => file,
                None => OpenOptions::new()
                    .read(true)
                    .write(true)
                    .create_new(true)
                    .share_mode(share)
                    .open(&path)?,
            };
            // Reserve new files exclusively above. Never let SQLite recreate a missing file.
            let db = Self::open(api, &filename, if create { 2 } else { 1 })?;
            // SAFETY: SQLCipher copies the raw-key bytes during this call, before any SQL.
            check(unsafe { (api.key)(db.handle, raw.as_ptr().cast(), raw.len() as i32) })?;
            drop(raw);
            db.configure(!create)?;
            // SAFETY: the database is live and the schema name is terminated.
            if create && unsafe { (api.db_readonly)(db.handle, c"main".as_ptr()) } != 0 {
                return Err(ErrorKind::PermissionDenied.into());
            }
            if fresh {
                db.exec("PRAGMA user_version=0")?; // materialize an encrypted first page
            }
            Ok(db)
        }

        pub(crate) fn memory() -> io::Result<Self> {
            let db = Self::open(api()?, c":memory:", 6)?;
            db.configure(true)?;
            Ok(db)
        }

        pub(crate) fn immutable(path: &Path) -> io::Result<Self> {
            let path = std::path::absolute(path)?;
            let _guard = checked_file(&path, FILE_SHARE_READ | FILE_SHARE_WRITE)?;
            let path = path.to_str().ok_or(INVALID)?;
            let path = path.strip_prefix(r"\\?\").unwrap_or(path);
            // Only drive-qualified local paths. Quote URI delimiters before adding our options.
            if path.as_bytes().get(1) != Some(&b':') {
                return Err(ErrorKind::Unsupported.into());
            }
            let escaped = path
                .replace('\\', "/")
                .replace('%', "%25")
                .replace('?', "%3f")
                .replace('#', "%23");
            let uri = CString::new(format!("file:/{escaped}?immutable=1")).map_err(|_| INVALID)?;
            let db = Self::open(api()?, &uri, 1 | 0x40)?;
            db.configure(true)?;
            Ok(db)
        }

        pub(crate) fn owned_image(bytes: Vec<u8>) -> io::Result<Self> {
            if bytes.len() < 100 || !bytes.starts_with(SQLITE_HEADER) {
                return Err(INVALID.into());
            }
            let mut db = Self::open(api()?, c":memory:", 6)?;
            // SQLite recommends 20 bytes of padding for untrusted serialized images.
            let size = bytes.len();
            db.image = Zeroizing::new(bytes);
            db.image
                .try_reserve_exact(20)
                .map_err(|_| ErrorKind::OutOfMemory)?;
            db.image.resize(size + 20, 0);
            if db.image[18..20] == [2, 2] {
                // A self-contained WAL snapshot must use rollback format in memory.
                db.image[18..20].fill(1);
            }
            // SAFETY: the allocation stays fixed until close and SQLite neither writes
            // nor frees it (SQLITE_DESERIALIZE_READONLY without FREEONCLOSE).
            check(unsafe {
                (db.api.deserialize)(
                    db.handle,
                    c"main".as_ptr(),
                    db.image.as_mut_ptr(),
                    size as i64,
                    db.image.len() as i64,
                    4,
                )
            })?;
            db.configure(true)?;
            Ok(db)
        }

        pub(crate) fn exec(&self, sql: &str) -> io::Result<()> {
            let sql = CString::new(sql).map_err(|_| ErrorKind::InvalidInput)?;
            // SAFETY: no callback or error buffer, and sql lives through the call.
            check(unsafe {
                (self.api.exec)(self.handle, sql.as_ptr(), None, null_mut(), null_mut())
            })
        }

        pub(crate) fn query(&self, sql: &str, args: &[&str]) -> io::Result<Vec<Value>> {
            let mut rows = Vec::new();
            self.each(sql, args, |row| {
                rows.push(row);
                Ok(())
            })?;
            Ok(rows)
        }

        pub(crate) fn run(&self, sql: &str, args: &[&str]) -> io::Result<()> {
            self.execute(sql, args, None)
        }

        pub(crate) fn each(
            &self,
            sql: &str,
            args: &[&str],
            mut visit: impl FnMut(Value) -> io::Result<()>,
        ) -> io::Result<()> {
            self.execute(sql, args, Some(&mut visit))
        }

        fn execute(
            &self,
            sql: &str,
            args: &[&str],
            mut rows: Option<&mut dyn FnMut(Value) -> io::Result<()>>,
        ) -> io::Result<()> {
            let api = self.api;
            let len = i32::try_from(sql.len()).map_err(|_| INVALID)?;
            if sql.is_empty() || sql.as_bytes().contains(&0) {
                return Err(ErrorKind::InvalidInput.into());
            }
            let mut ptr = null_mut();
            let mut tail = null();
            // SAFETY: SQL has an explicit byte length, and prepare_v2 copies it.
            // The private statement is finalized before args expire, so SQLITE_STATIC
            // (null destructor) can borrow each text parameter, including embedded NULs.
            unsafe {
                let rc =
                    (api.prepare_v2)(self.handle, sql.as_ptr().cast(), len, &mut ptr, &mut tail);
                if rc == 1 {
                    let message = (api.errmsg)(self.handle);
                    if !message.is_null() {
                        let bytes = CStr::from_ptr(message).to_bytes();
                        if bytes.starts_with(b"no such column")
                            || bytes.starts_with(b"no such table")
                        {
                            return Err(ErrorKind::Unsupported.into());
                        }
                    }
                }
                check(rc)?;
                if ptr.is_null() {
                    return Err(ErrorKind::InvalidInput.into());
                }
                let stmt = Prepared { db: self, ptr };
                let used = tail.cast::<u8>().offset_from(sql.as_ptr()) as usize;
                if !sql.as_bytes()[used..].iter().all(u8::is_ascii_whitespace)
                    || (api.bind_parameter_count)(ptr) as usize != args.len()
                {
                    return Err(ErrorKind::InvalidInput.into());
                }
                for (index, text) in args.iter().enumerate() {
                    let len = text.len().try_into().map_err(|_| INVALID)?;
                    check((api.bind_text)(
                        ptr,
                        index as i32 + 1,
                        text.as_ptr().cast(),
                        len,
                        None,
                    ))?;
                }
                loop {
                    match (api.step)(ptr) {
                        100 => {
                            if let Some(result) = &mut rows {
                                result(stmt.row()?)?;
                            }
                        }
                        101 => return Ok(()),
                        status => return check(status),
                    }
                }
            }
        }
    }

    struct Prepared<'db> {
        db: &'db Db,
        ptr: Statement,
    }

    impl Drop for Prepared<'_> {
        fn drop(&mut self) {
            // SAFETY: Prepared exclusively owns this statement.
            unsafe { (self.db.api.finalize)(self.ptr) };
        }
    }

    impl Prepared<'_> {
        // Only called after SQLITE_ROW. Copy all SQLite-owned data before the next step.
        unsafe fn row(&self) -> io::Result<Value> {
            let api = self.db.api;
            let stmt = self.ptr;
            let mut row = Map::new();
            for i in 0..(api.column_count)(stmt) {
                let name = (api.column_name)(stmt, i);
                if name.is_null() {
                    return Err(INVALID.into());
                }
                let name = CStr::from_ptr(name)
                    .to_str()
                    .map_err(|_| INVALID)?
                    .to_owned();
                let value = match (api.column_type)(stmt, i) {
                    1 => Value::from((api.column_int64)(stmt, i)),
                    2 => Value::from((api.column_double)(stmt, i)),
                    kind @ (3 | 4) => {
                        let data = if kind == 3 {
                            (api.column_text)(stmt, i)
                        } else {
                            (api.column_blob)(stmt, i).cast::<u8>()
                        };
                        let len = (api.column_bytes)(stmt, i) as usize;
                        if data.is_null() && (kind == 3 || len != 0) {
                            return Err(INVALID.into());
                        }
                        // SQLite may return NULL for a zero-length BLOB.
                        let bytes = if len == 0 {
                            &[]
                        } else {
                            slice::from_raw_parts(data, len)
                        };
                        if kind == 3 {
                            Value::from(str::from_utf8(bytes).map_err(|_| INVALID)?)
                        } else {
                            Value::Array(bytes.iter().copied().map(Value::from).collect())
                        }
                    }
                    5 => Value::Null,
                    _ => return Err(INVALID.into()),
                };
                row.insert(name, value);
            }
            Ok(Value::Object(row))
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use serde_json::json;

        #[test]
        fn dpapi_preserves_binary_keys_and_rejects_bad_sizes() -> io::Result<()> {
            let mut secret = [0u8; 32];
            secret[..4].copy_from_slice(&[0x0f, 0x10, 0xab, 0xff]);
            let envelope = Protected::transform(&secret, true)?;
            let plain = Protected::transform(envelope.bytes(), false)?;
            let mut raw = [0; 67];
            encode_key(plain.bytes(), &mut raw)?;
            assert_eq!(&raw[..10], b"x'0f10abff");
            assert_eq!(&raw[10..66], &[b'0'; 56]);
            assert_eq!(raw[66], b'\'');
            assert!(encode_key(&secret[..31], &mut raw).is_err());
            assert!(encode_key(&[0; 33], &mut raw).is_err());
            Ok(())
        }

        #[test]
        fn image_owns_a_read_only_snapshot_and_preserves_sql_types() -> io::Result<()> {
            // One empty 512-byte SQLite leaf page, WAL header, user_version 77.
            let mut page = [0; 512];
            page[..16].copy_from_slice(b"SQLite format 3\0");
            page[16..24].copy_from_slice(&[2, 0, 2, 2, 0, 64, 32, 32]);
            page[31] = 1;
            page[47] = 4;
            page[59] = 1;
            page[63] = 77;
            page[100] = 13;
            page[105] = 2;
            let db = Db::owned_image(page.to_vec())?;
            assert_eq!(&page[18..20], &[2, 2]);
            page.fill(0);
            assert_eq!(
                db.query("PRAGMA user_version", &[])?,
                [json!({"user_version": 77})]
            );
            assert_eq!(
                db.query("PRAGMA trusted_schema", &[])?,
                [json!({"trusted_schema": 0})]
            );
            assert!(db.exec("CREATE TABLE changed(x)").is_err());
            assert!(db.query("SELECT ?", &[]).is_err());
            assert!(db.query("SELECT 1; SELECT 2", &[]).is_err());
            assert_eq!(
            db.query("SELECT ? AS t, x'00ff' AS b, x'' AS e, NULL AS n, 1.25 AS f, 9007199254740993 AS i", &["文\0z"])?,
            [json!({"t": "文\0z", "b": [0, 255], "e": [], "n": null, "f": 1.25, "i": 9007199254740993i64})]
        );
            assert!(Db::owned_image(page.to_vec()).is_err());
            Ok(())
        }

        struct Scratch(PathBuf);
        impl Drop for Scratch {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        #[test]
        fn protected_database_reopens_read_only_and_never_replaces_a_lost_key() -> io::Result<()> {
            let root = std::env::current_exe()?
                .with_file_name(format!("cipher-test-{}", std::process::id()));
            fs::create_dir(&root)?;
            let root = Scratch(root);
            let path = root.0.join("历史.db");
            let key = root.0.join("历史.db.key");
            assert!(Db::encrypted(&path, false).is_err());
            assert!(!path.exists() && !key.exists());
            let db = Db::encrypted(&path, true)?;
            db.exec("CREATE TABLE records(v TEXT); BEGIN")?;
            db.run("INSERT INTO records VALUES(?)", &["dropped"])?;
            db.exec("ROLLBACK")?;
            db.run("INSERT INTO records VALUES(?)", &["'synthetic'"])?;
            drop(db);
            assert!(!fs::read(&path)?.starts_with(b"SQLite format 3\0"));
            let db = Db::encrypted(&path, false)?;
            assert_eq!(
                db.query("SELECT v FROM records", &[])?,
                [json!({"v": "'synthetic'"})]
            );
            assert!(db.run("DELETE FROM records", &[]).is_err());
            drop(db);
            let other = root.0.join("other.db");
            drop(Db::encrypted(&other, true)?);
            fs::copy(root.0.join("other.db.key"), &key)?;
            assert!(Db::encrypted(&path, false).is_err());
            fs::remove_file(&key)?;
            assert!(Db::encrypted(&path, true).is_err());
            assert!(!key.exists());
            Ok(())
        }
    }
}
