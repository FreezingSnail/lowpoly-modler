//! Shared endpoint resolution and ownership checks for the desktop scene bridge.
//!
//! Both the Tauri app and the bundled `modler-mcp` helper resolve the same
//! user-private Unix-domain socket. The socket lives in a short, deterministic
//! directory so GUI and terminal environments agree and `sockaddr_un` stays
//! within its platform length. No TCP listener is involved.
//!
//! The server takes an exclusive lifetime lock before creating or cleaning the
//! endpoint. Cleaning never removes a live socket, a symlink or any unexpected
//! file, and both sides verify the peer UID before exchanging scene traffic.

use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};

/// Environment override used by tests and explicit development harnesses.
pub const SOCKET_ENV: &str = "MODLER_SCENE_SOCKET";

/// Stable leaf socket name shared by both executables.
pub const SOCKET_FILE_NAME: &str = "scene-v1.sock";

/// Lock file held by the app for the lifetime of the endpoint.
pub const LOCK_FILE_NAME: &str = ".scene-v1.lock";

/// Ownership and endpoint failures. Messages never include credentials.
#[derive(Debug)]
pub enum EndpointError {
    Io(io::Error),
    /// The directory or socket is not owned by the effective user.
    WrongOwner {
        path: PathBuf,
        expected: u32,
        actual: u32,
    },
    /// The directory or socket is accessible to another user.
    InsecurePermissions {
        path: PathBuf,
        mode: u32,
    },
    /// The path is a symlink or an unexpected file type.
    UnexpectedFile {
        path: PathBuf,
        kind: String,
    },
    /// Another process already owns the endpoint lock.
    Locked {
        path: PathBuf,
    },
    /// A listener is still accepting on the existing endpoint.
    LiveEndpoint {
        path: PathBuf,
    },
    /// The peer on a connected socket is not the effective user.
    WrongPeer {
        expected: u32,
        actual: u32,
    },
}

impl fmt::Display for EndpointError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(formatter, "scene endpoint I/O failed: {error}"),
            Self::WrongOwner {
                path,
                expected,
                actual,
            } => write!(
                formatter,
                "{} is owned by uid {actual}, expected uid {expected}",
                path.display()
            ),
            Self::InsecurePermissions { path, mode } => write!(
                formatter,
                "{} has insecure permissions {mode:o}; owner-only access is required",
                path.display()
            ),
            Self::UnexpectedFile { path, kind } => {
                write!(
                    formatter,
                    "{} is a {kind}, not a private scene directory or socket",
                    path.display()
                )
            }
            Self::Locked { path } => {
                write!(
                    formatter,
                    "{} is held by another Modler instance",
                    path.display()
                )
            }
            Self::LiveEndpoint { path } => {
                write!(
                    formatter,
                    "{} is still accepting connections",
                    path.display()
                )
            }
            Self::WrongPeer { expected, actual } => write!(
                formatter,
                "scene peer uid {actual} does not match the effective uid {expected}"
            ),
        }
    }
}

impl std::error::Error for EndpointError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(error) => Some(error),
            _ => None,
        }
    }
}

impl From<io::Error> for EndpointError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

/// Effective user id for this process.
pub fn effective_uid() -> u32 {
    // SAFETY: geteuid has no preconditions and cannot fail.
    unsafe { libc::geteuid() }
}

/// Canonical short socket path for the current user.
///
/// macOS caps `sun_path` at 104 bytes, so the directory name only contains the
/// uid and the leaf is fixed.
pub fn default_socket_path() -> PathBuf {
    PathBuf::from("/tmp")
        .join(format!("lowpoly-modler-{}", effective_uid()))
        .join(SOCKET_FILE_NAME)
}

/// Resolve the endpoint used by both executables.
///
/// `MODLER_SCENE_SOCKET` is an explicit development/test override. Without it,
/// both the app and the helper resolve [`default_socket_path`].
pub fn resolve_socket_path() -> PathBuf {
    std::env::var_os(SOCKET_ENV)
        .map(PathBuf::from)
        .unwrap_or_else(default_socket_path)
}

fn file_kind(metadata: &fs::Metadata) -> &'static str {
    let file_type = metadata.file_type();
    if file_type.is_symlink() {
        "symlink"
    } else if file_type.is_dir() {
        "directory"
    } else if file_type.is_file() {
        "regular file"
    } else if file_type.is_socket() {
        "socket"
    } else {
        "special file"
    }
}

fn verified_metadata(path: &Path) -> Result<fs::Metadata, EndpointError> {
    let link = fs::symlink_metadata(path)?;
    if link.file_type().is_symlink() {
        return Err(EndpointError::UnexpectedFile {
            path: path.to_path_buf(),
            kind: "symlink".to_owned(),
        });
    }
    let metadata = fs::metadata(path)?;
    let uid = effective_uid();
    if metadata.uid() != uid {
        return Err(EndpointError::WrongOwner {
            path: path.to_path_buf(),
            expected: uid,
            actual: metadata.uid(),
        });
    }
    Ok(metadata)
}

fn verify_private_directory(path: &Path) -> Result<(), EndpointError> {
    let metadata = verified_metadata(path)?;
    if !metadata.is_dir() {
        return Err(EndpointError::UnexpectedFile {
            path: path.to_path_buf(),
            kind: file_kind(&metadata).to_owned(),
        });
    }
    let mode = metadata.permissions().mode() & 0o777;
    if mode & 0o077 != 0 {
        return Err(EndpointError::InsecurePermissions {
            path: path.to_path_buf(),
            mode,
        });
    }
    Ok(())
}

/// Verify an existing owner-only directory.
pub fn verify_private_dir(path: &Path) -> Result<(), EndpointError> {
    verify_private_directory(path)
}

/// Create the private directory if needed, then verify it.
pub fn ensure_private_dir(path: &Path) -> Result<(), EndpointError> {
    match fs::symlink_metadata(path) {
        Ok(_) => verify_private_directory(path),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            fs::DirBuilder::new().mode(0o700).create(path)?;
            // Ignore a permissive umask for the final re-check.
            fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
            verify_private_directory(path)
        }
        Err(error) => Err(EndpointError::Io(error)),
    }
}

fn try_live(path: &Path) -> Result<bool, EndpointError> {
    match UnixStream::connect(path) {
        Ok(stream) => {
            drop(stream);
            Ok(true)
        }
        Err(error) => match error.kind() {
            io::ErrorKind::ConnectionRefused
            | io::ErrorKind::NotFound
            | io::ErrorKind::ConnectionReset => Ok(false),
            _ => Err(EndpointError::Io(error)),
        },
    }
}

/// Remove a stale owned socket. A live socket or unexpected path is rejected.
pub fn prepare_socket_path(path: &Path) -> Result<(), EndpointError> {
    let Some(parent) = path.parent() else {
        return Err(EndpointError::UnexpectedFile {
            path: path.to_path_buf(),
            kind: "path without a parent".to_owned(),
        });
    };
    verify_private_directory(parent)?;

    match fs::symlink_metadata(path) {
        Ok(link) => {
            if link.file_type().is_symlink() {
                return Err(EndpointError::UnexpectedFile {
                    path: path.to_path_buf(),
                    kind: "symlink".to_owned(),
                });
            }
            let metadata = verified_metadata(path)?;
            if !metadata.file_type().is_socket() {
                return Err(EndpointError::UnexpectedFile {
                    path: path.to_path_buf(),
                    kind: file_kind(&metadata).to_owned(),
                });
            }
            if try_live(path)? {
                return Err(EndpointError::LiveEndpoint {
                    path: path.to_path_buf(),
                });
            }
            fs::remove_file(path)?;
            Ok(())
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(EndpointError::Io(error)),
    }
}

/// Restrict a bound socket to the effective user.
pub fn set_socket_owner_only(path: &Path) -> Result<(), EndpointError> {
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    verify_socket(path)
}

fn verify_socket(path: &Path) -> Result<(), EndpointError> {
    let metadata = verified_metadata(path)?;
    if !metadata.file_type().is_socket() {
        return Err(EndpointError::UnexpectedFile {
            path: path.to_path_buf(),
            kind: file_kind(&metadata).to_owned(),
        });
    }
    let mode = metadata.permissions().mode() & 0o777;
    if mode & 0o077 != 0 {
        return Err(EndpointError::InsecurePermissions {
            path: path.to_path_buf(),
            mode,
        });
    }
    Ok(())
}

/// Remove the endpoint only when it is a quiescent socket owned by this user.
pub fn remove_socket_if_owned(path: &Path) -> Result<(), EndpointError> {
    match fs::symlink_metadata(path) {
        Ok(link) => {
            if link.file_type().is_symlink() {
                return Err(EndpointError::UnexpectedFile {
                    path: path.to_path_buf(),
                    kind: "symlink".to_owned(),
                });
            }
            verify_socket(path)?;
            if try_live(path)? {
                return Err(EndpointError::LiveEndpoint {
                    path: path.to_path_buf(),
                });
            }
            fs::remove_file(path)?;
            Ok(())
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(EndpointError::Io(error)),
    }
}

/// Remove the socket after the owning process has dropped its listener.
///
/// The caller must still hold the exclusive endpoint lock. This path avoids a
/// connect probe (which can observe a closing listener as live on macOS) while
/// still refusing symlinks, foreign owners and unexpected files.
pub fn remove_owned_socket_after_listener(path: &Path) -> Result<(), EndpointError> {
    match fs::symlink_metadata(path) {
        Ok(link) => {
            if link.file_type().is_symlink() {
                return Err(EndpointError::UnexpectedFile {
                    path: path.to_path_buf(),
                    kind: "symlink".to_owned(),
                });
            }
            verify_socket(path)?;
            fs::remove_file(path)?;
            Ok(())
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(EndpointError::Io(error)),
    }
}

/// Exclusive lifetime lock for the endpoint directory.
pub struct EndpointLock {
    file: File,
    path: PathBuf,
}

impl fmt::Debug for EndpointLock {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("EndpointLock")
            .field("path", &self.path)
            .finish()
    }
}

impl EndpointLock {
    /// Take the non-blocking exclusive lock, creating the owner-only file.
    pub fn acquire(directory: &Path) -> Result<Self, EndpointError> {
        verify_private_directory(directory)?;
        let path = directory.join(LOCK_FILE_NAME);

        match fs::symlink_metadata(&path) {
            Ok(link) if link.file_type().is_symlink() => {
                return Err(EndpointError::UnexpectedFile {
                    path,
                    kind: "symlink".to_owned(),
                })
            }
            Ok(metadata) => {
                if !metadata.is_file() {
                    return Err(EndpointError::UnexpectedFile {
                        path,
                        kind: file_kind(&metadata).to_owned(),
                    });
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(EndpointError::Io(error)),
        }

        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .mode(0o600)
            .open(&path)?;
        let metadata = verified_metadata(&path)?;
        if !metadata.is_file() {
            return Err(EndpointError::UnexpectedFile {
                path,
                kind: file_kind(&metadata).to_owned(),
            });
        }
        let mode = metadata.permissions().mode() & 0o777;
        if mode & 0o077 != 0 {
            return Err(EndpointError::InsecurePermissions { path, mode });
        }

        // SAFETY: flock operates on a valid owned file descriptor.
        let result = unsafe {
            libc::flock(
                std::os::unix::io::AsRawFd::as_raw_fd(&file),
                libc::LOCK_EX | libc::LOCK_NB,
            )
        };
        if result != 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(libc::EWOULDBLOCK) {
                return Err(EndpointError::Locked { path });
            }
            return Err(EndpointError::Io(error));
        }

        Ok(Self { file, path })
    }

    /// Lock file path for diagnostics and tests.
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for EndpointLock {
    fn drop(&mut self) {
        // SAFETY: unlock a still-open owned descriptor; ignore errors on drop.
        unsafe {
            libc::flock(
                std::os::unix::io::AsRawFd::as_raw_fd(&self.file),
                libc::LOCK_UN,
            );
        }
    }
}

/// Peer uid reported by the OS for a connected Unix socket.
pub fn peer_uid(stream: &UnixStream) -> io::Result<u32> {
    #[cfg(target_os = "macos")]
    {
        use std::mem::{size_of, MaybeUninit};
        use std::os::unix::io::AsRawFd;

        let mut credentials = MaybeUninit::<libc::xucred>::zeroed();
        let mut length = size_of::<libc::xucred>() as libc::socklen_t;
        // SAFETY: `credentials` is a correctly sized writable out-parameter and
        // `length` describes its size for the duration of the call.
        let result = unsafe {
            libc::getsockopt(
                stream.as_raw_fd(),
                libc::SOL_LOCAL,
                libc::LOCAL_PEERCRED,
                credentials.as_mut_ptr().cast(),
                &mut length,
            )
        };
        if result != 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: getsockopt succeeded and initialised the credential.
        let credentials = unsafe { credentials.assume_init() };
        Ok(credentials.cr_uid)
    }
    #[cfg(not(target_os = "macos"))]
    {
        use std::mem::MaybeUninit;
        use std::os::unix::io::AsRawFd;

        let mut credentials = MaybeUninit::<libc::ucred>::zeroed();
        let mut length = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
        // SAFETY: `credentials` is a correctly sized writable out-parameter.
        let result = unsafe {
            libc::getsockopt(
                stream.as_raw_fd(),
                libc::SOL_SOCKET,
                libc::SO_PEERCRED,
                credentials.as_mut_ptr().cast(),
                &mut length,
            )
        };
        if result != 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: getsockopt succeeded and initialised the credential.
        let credentials = unsafe { credentials.assume_init() };
        Ok(credentials.uid)
    }
}

/// Compare a peer uid with the effective uid.
pub fn validate_peer_uid(expected: u32, actual: u32) -> Result<(), EndpointError> {
    if actual == expected {
        Ok(())
    } else {
        Err(EndpointError::WrongPeer { expected, actual })
    }
}

/// Reject a connected peer that is not the effective user.
pub fn require_same_user(stream: &UnixStream) -> Result<(), EndpointError> {
    let expected = effective_uid();
    let actual = peer_uid(stream)?;
    validate_peer_uid(expected, actual)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::net::UnixListener;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TestDir(PathBuf);

    impl TestDir {
        fn new() -> Self {
            // The kernel's `sun_path` bound is short; keep runtime socket
            // fixtures short while the test source stays in the repository.
            let base = Path::new("/tmp/modler-scene-ipc-tests");
            fs::create_dir_all(&base).unwrap();
            let id = format!(
                "{}-{}-{}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::SeqCst),
                effective_uid()
            );
            let path = base.join(id);
            fs::create_dir(&path).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
            Self(path)
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn default_path_is_short_and_user_specific() {
        let path = default_socket_path();
        let expected_dir = format!("lowpoly-modler-{}", effective_uid());
        assert!(path.to_string_lossy().contains(&expected_dir));
        assert_eq!(path.file_name().unwrap(), SOCKET_FILE_NAME);
        assert!(path.as_os_str().len() < 100);
    }

    #[test]
    fn private_directory_is_created_owner_only() {
        let dir = TestDir::new();
        let leaf = dir.0.join("nested");
        ensure_private_dir(&leaf).unwrap();
        verify_private_dir(&leaf).unwrap();
        let metadata = fs::metadata(&leaf).unwrap();
        assert_eq!(metadata.permissions().mode() & 0o777, 0o700);
    }

    #[test]
    fn permissive_directory_is_rejected() {
        let dir = TestDir::new();
        fs::set_permissions(&dir.0, fs::Permissions::from_mode(0o755)).unwrap();
        let error = verify_private_dir(&dir.0).unwrap_err();
        assert!(matches!(error, EndpointError::InsecurePermissions { .. }));
    }

    #[test]
    fn symlink_directory_is_rejected() {
        let dir = TestDir::new();
        let target = dir.0.join("target");
        fs::create_dir(&target).unwrap();
        let link = dir.0.join("link");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let error = verify_private_dir(&link).unwrap_err();
        assert!(matches!(error, EndpointError::UnexpectedFile { .. }));
    }

    #[test]
    fn lifetime_lock_is_exclusive_and_released() {
        let dir = TestDir::new();
        let lock = EndpointLock::acquire(&dir.0).unwrap();
        assert!(EndpointLock::acquire(&dir.0).is_err());
        drop(lock);
        EndpointLock::acquire(&dir.0).unwrap();
    }

    #[test]
    fn stale_socket_is_removed_but_live_socket_is_kept() {
        let dir = TestDir::new();
        let socket = dir.0.join(SOCKET_FILE_NAME);

        let listener = UnixListener::bind(&socket).unwrap();
        set_socket_owner_only(&socket).unwrap();
        let error = prepare_socket_path(&socket).unwrap_err();
        assert!(matches!(error, EndpointError::LiveEndpoint { .. }));
        assert!(socket.exists());
        drop(listener);

        std::thread::sleep(std::time::Duration::from_millis(20));
        prepare_socket_path(&socket).unwrap();
        assert!(!socket.exists());
    }

    #[test]
    fn unexpected_regular_file_is_never_removed() {
        let dir = TestDir::new();
        let socket = dir.0.join(SOCKET_FILE_NAME);
        fs::write(&socket, b"do not delete").unwrap();
        let error = prepare_socket_path(&socket).unwrap_err();
        assert!(matches!(error, EndpointError::UnexpectedFile { .. }));
        assert_eq!(fs::read(&socket).unwrap(), b"do not delete");
    }

    #[test]
    fn socket_receives_owner_only_permissions() {
        let dir = TestDir::new();
        let socket = dir.0.join(SOCKET_FILE_NAME);
        let _listener = UnixListener::bind(&socket).unwrap();
        set_socket_owner_only(&socket).unwrap();
        assert_eq!(
            fs::metadata(&socket).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    #[test]
    fn peer_credentials_report_the_effective_user() {
        let dir = TestDir::new();
        let socket = dir.0.join(SOCKET_FILE_NAME);
        let listener = UnixListener::bind(&socket).unwrap();
        let client = UnixStream::connect(&socket).unwrap();
        let (server, _) = listener.accept().unwrap();
        assert_eq!(peer_uid(&server).unwrap(), effective_uid());
        assert_eq!(peer_uid(&client).unwrap(), effective_uid());
        require_same_user(&server).unwrap();
        require_same_user(&client).unwrap();
    }

    #[test]
    fn foreign_peer_uid_is_rejected() {
        assert!(validate_peer_uid(501, 501).is_ok());
        let error = validate_peer_uid(501, 502).unwrap_err();
        assert!(matches!(
            error,
            EndpointError::WrongPeer {
                expected: 501,
                actual: 502
            }
        ));
    }

    #[test]
    fn remove_owned_socket_refuses_a_live_endpoint() {
        let dir = TestDir::new();
        let socket = dir.0.join(SOCKET_FILE_NAME);
        let listener = UnixListener::bind(&socket).unwrap();
        set_socket_owner_only(&socket).unwrap();
        let error = remove_socket_if_owned(&socket).unwrap_err();
        assert!(matches!(error, EndpointError::LiveEndpoint { .. }));
        drop(listener);
    }

    #[test]
    fn owned_socket_is_removed_after_its_listener_drops() {
        let dir = TestDir::new();
        let socket = dir.0.join(SOCKET_FILE_NAME);
        let listener = UnixListener::bind(&socket).unwrap();
        set_socket_owner_only(&socket).unwrap();
        drop(listener);
        remove_owned_socket_after_listener(&socket).unwrap();
        assert!(!socket.exists());
    }

    #[test]
    fn owned_removal_still_rejects_unexpected_files() {
        let dir = TestDir::new();
        let socket = dir.0.join(SOCKET_FILE_NAME);
        fs::write(&socket, b"keep").unwrap();
        let error = remove_owned_socket_after_listener(&socket).unwrap_err();
        assert!(matches!(error, EndpointError::UnexpectedFile { .. }));
        assert_eq!(fs::read(&socket).unwrap(), b"keep");
    }
}
