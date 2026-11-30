//! Copies of programs the host installs per version, under Buzz's data folder
//! for this OS and shared by every Buzz build on the computer. A manifest
//! declares one as `"managed": { "dir": …, "entry": … }`; the caller names the
//! version to run.

use std::path::{Path, PathBuf};

use buzzodz_plugins::ManagedCopy;

/// Returned when the version has no program, so a caller can read `current`
/// again and retry: another build may have pruned the version it read.
pub(crate) const NOT_INSTALLED: &str = "not-installed";

/// Where `dir` lives. These are the folders the plugins' install scripts used,
/// so existing installs stay where they are.
pub(crate) fn root(dir: &str) -> Result<PathBuf, String> {
    let data = if cfg!(target_os = "macos") {
        dirs::home_dir().map(|home| home.join("Library/Application Support/Buzz"))
    } else if cfg!(windows) {
        dirs::data_local_dir().map(|local| local.join("Buzz"))
    } else {
        std::env::var_os("XDG_DATA_HOME")
            .filter(|value| Path::new(value).is_absolute())
            .map(PathBuf::from)
            .or_else(|| dirs::home_dir().map(|home| home.join(".local/share")))
            .map(|data| data.join("buzz"))
    };
    Ok(data.ok_or("No data folder")?.join(dir))
}

/// Dot-separated groups of ASCII digits, so a version always names one folder.
pub(crate) fn valid_version(version: &str) -> bool {
    !version.is_empty()
        && version.len() <= 64
        && version
            .split('.')
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
}

/// The program of `version` inside `root`. Every folder from the root down,
/// and the program itself, must be a real one rather than a link, so the path
/// can't lead outside the root; nothing is looked up on PATH.
pub(crate) fn program(
    root: &Path,
    managed: &ManagedCopy,
    program: &str,
    version: &str,
) -> Result<PathBuf, String> {
    if !valid_version(version) {
        return Err("Invalid version".into());
    }
    let entry = managed.entry.as_deref().unwrap_or(program);
    let mut path = root.to_path_buf();
    let mut parts: Vec<String> = std::iter::once(version)
        .chain(entry.split('/'))
        .map(str::to_owned)
        .collect();
    if cfg!(windows) {
        let last = parts.last_mut().expect("an entry has a name");
        if Path::new(last.as_str()).extension().is_none() {
            last.push_str(".exe");
        }
    }
    check(&path, true)?;
    let count = parts.len();
    for (index, part) in parts.into_iter().enumerate() {
        path.push(part);
        check(&path, index + 1 < count)?;
    }
    Ok(path)
}

/// A real folder, or for the last part a real file; a link is refused.
fn check(path: &Path, folder: bool) -> Result<(), String> {
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(NOT_INSTALLED.into())
        }
        Err(_) => return Err("Could not read the managed copy".into()),
    };
    if is_link(&metadata) {
        return Err("The managed copy is a link".into());
    }
    let kind = if folder {
        metadata.is_dir()
    } else {
        metadata.is_file()
    };
    if kind {
        Ok(())
    } else {
        Err("The managed copy is not a regular file".into())
    }
}

/// Symlinks everywhere, and on Windows also junctions and other reparse points.
fn is_link(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    metadata.file_type().is_symlink()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn managed(entry: Option<&str>) -> ManagedCopy {
        ManagedCopy {
            dir: "agent".into(),
            entry: entry.map(str::to_owned),
        }
    }

    fn file(path: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "").unwrap();
    }

    fn name(base: &str) -> String {
        if cfg!(windows) {
            format!("{base}.exe")
        } else {
            base.into()
        }
    }

    #[test]
    fn versions_are_dotted_digits() {
        for version in ["1", "2.1.305", "0.172.0"] {
            assert!(valid_version(version), "{version}");
        }
        for version in [
            "",
            ".",
            "..",
            "1..2",
            ".1",
            "1.",
            "1.a",
            "1/2",
            &"1".repeat(65),
        ] {
            assert!(!valid_version(version), "{version}");
        }
    }

    #[test]
    fn runs_the_named_version() {
        let root = tempfile::tempdir().unwrap();
        let expected = root.path().join("1.2.3").join("bin").join(name("agent"));
        file(&expected);
        assert_eq!(
            program(root.path(), &managed(Some("bin/agent")), "agent", "1.2.3"),
            Ok(expected)
        );
        assert_eq!(
            program(root.path(), &managed(None), "agent", "1.2.4"),
            Err(NOT_INSTALLED.into())
        );
        assert_eq!(
            program(root.path(), &managed(None), "agent", ".."),
            Err("Invalid version".into())
        );
    }

    #[cfg(unix)]
    #[test]
    fn refuses_links_at_every_level() {
        use std::os::unix::fs::symlink;
        let outside = tempfile::tempdir().unwrap();
        file(&outside.path().join("bin/agent"));
        let root = tempfile::tempdir().unwrap();
        // A version folder that is a link.
        symlink(outside.path(), root.path().join("1")).unwrap();
        // A folder inside a version that is a link.
        std::fs::create_dir(root.path().join("2")).unwrap();
        symlink(outside.path().join("bin"), root.path().join("2/bin")).unwrap();
        // The program itself.
        std::fs::create_dir_all(root.path().join("3/bin")).unwrap();
        symlink(
            outside.path().join("bin/agent"),
            root.path().join("3/bin/agent"),
        )
        .unwrap();
        for version in ["1", "2", "3"] {
            assert_eq!(
                program(root.path(), &managed(Some("bin/agent")), "agent", version),
                Err("The managed copy is a link".into()),
                "{version}"
            );
        }
        // The root itself.
        let parent = tempfile::tempdir().unwrap();
        symlink(root.path(), parent.path().join("agent")).unwrap();
        file(&root.path().join("4/bin/agent"));
        assert_eq!(
            program(
                &parent.path().join("agent"),
                &managed(Some("bin/agent")),
                "agent",
                "4"
            ),
            Err("The managed copy is a link".into())
        );
    }
}
