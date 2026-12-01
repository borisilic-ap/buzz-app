use super::*;

/// A temp folder by its real path, so no link above it (macOS `/var`) trips
/// the refusal.
fn dir() -> (tempfile::TempDir, PathBuf) {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().canonicalize().unwrap();
    (temp, path)
}

#[cfg(unix)]
fn symlink(target: &Path, path: &Path) {
    std::os::unix::fs::symlink(target, path).unwrap();
}

#[cfg(windows)]
fn symlink(target: &Path, path: &Path) {
    junction::create(target, path).unwrap();
}

fn only_temp_files_gone(folder: &Path) {
    let left: Vec<_> = std::fs::read_dir(folder)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|name| name.ends_with(".tmp"))
        .collect();
    assert!(left.is_empty(), "{left:?}");
}

#[test]
fn write_file_replaces_whole_and_makes_its_folder() {
    let (_temp, base) = dir();
    let file = base.join("a/b/auth.json");
    write_file(&file, b"one").unwrap();
    write_file(&file, b"two").unwrap();
    assert_eq!(std::fs::read(&file).unwrap(), b"two");
    only_temp_files_gone(&base.join("a/b"));
}

#[test]
fn writes_refuse_a_linked_folder_above() {
    let (_temp, base) = dir();
    let (_outside, outside) = dir();
    symlink(&outside, &base.join("linked"));
    let file = base.join("linked/auth.json");
    assert!(write_file(&file, b"x").is_err());
    std::fs::write(outside.join("from"), "x").unwrap();
    let copy = CopyOptions::default();
    assert!(copy_file(&outside.join("from"), &file, &copy).is_err());
    assert!(copy_file(&file, &base.join("to"), &copy).is_err());
    std::fs::write(outside.join("auth.json"), "x").unwrap();
    assert!(remove(&file).is_err());
    assert!(outside.join("auth.json").exists());
    assert!(link(&outside, &base.join("linked/x")).is_err());
}

#[cfg(unix)]
#[test]
fn writes_refuse_a_linked_file() {
    let (_temp, base) = dir();
    std::fs::write(base.join("real"), "keep").unwrap();
    symlink(&base.join("real"), &base.join("file"));
    assert!(write_file(&base.join("file"), b"x").is_err());
    assert!(remove(&base.join("file")).is_err());
    std::fs::write(base.join("from"), "x").unwrap();
    let options = CopyOptions::default();
    assert!(copy_file(&base.join("from"), &base.join("file"), &options).is_err());
    assert!(copy_file(&base.join("file"), &base.join("to"), &options).is_err());
    assert_eq!(std::fs::read(base.join("real")).unwrap(), b"keep");
}

#[test]
fn copy_file_keeps_the_time_finishes_the_line_and_never_clobbers() {
    let (_temp, base) = dir();
    let from = base.join("rollout.jsonl");
    std::fs::write(&from, "{\"a\":1}").unwrap();
    let old = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000);
    std::fs::File::options()
        .write(true)
        .open(&from)
        .unwrap()
        .set_modified(old)
        .unwrap();
    let to = base.join("home/sessions/2026/rollout.jsonl");
    let options = CopyOptions {
        keep_mtime: true,
        no_clobber: true,
        ensure_trailing_newline: true,
    };
    assert!(copy_file(&from, &to, &options).unwrap());
    assert_eq!(std::fs::read(&to).unwrap(), b"{\"a\":1}\n");
    assert_eq!(std::fs::metadata(&to).unwrap().modified().unwrap(), old);
    std::fs::write(&from, "new").unwrap();
    assert!(!copy_file(&from, &to, &options).unwrap());
    assert_eq!(std::fs::read(&to).unwrap(), b"{\"a\":1}\n");
    assert!(copy_file(&from, &to, &CopyOptions::default()).unwrap());
    assert_eq!(std::fs::read(&to).unwrap(), b"new");
    only_temp_files_gone(to.parent().unwrap());
}

#[test]
fn remove_takes_only_files() {
    let (_temp, base) = dir();
    remove(&base.join("missing")).unwrap();
    std::fs::write(base.join("file"), "x").unwrap();
    remove(&base.join("file")).unwrap();
    assert!(!base.join("file").exists());
    std::fs::create_dir(base.join("folder")).unwrap();
    assert!(remove(&base.join("folder")).is_err());
}

fn private(base: &Path, name: &str) -> PathBuf {
    let folder = base.join(name);
    std::fs::create_dir(&folder).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    #[cfg(windows)]
    crate::private_folder::make_at(&folder).unwrap();
    folder
}

#[test]
fn delete_private_stays_inside_private_folders() {
    let (_temp, data) = dir();
    let folder = private(&data, "codex-login");
    std::fs::create_dir_all(folder.join("a/b")).unwrap();
    std::fs::write(folder.join("a/b/auth.json"), "x").unwrap();
    delete_private(&data, &folder.join("a")).unwrap();
    assert!(!folder.join("a").exists());
    delete_private(&data, &folder).unwrap();
    assert!(!folder.exists());

    std::fs::create_dir(data.join("codex")).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(data.join("codex"), std::fs::Permissions::from_mode(0o755))
            .unwrap();
        assert!(delete_private(&data, &data.join("codex")).is_err());
    }
    assert!(delete_private(&data, &data).is_err());
    let (_outside, outside) = dir();
    assert!(delete_private(&data, &outside).is_err());
}

#[test]
fn delete_private_removes_a_link_but_not_what_it_names() {
    let (_temp, data) = dir();
    let (_outside, outside) = dir();
    std::fs::write(outside.join("keep"), "x").unwrap();
    let folder = private(&data, "review-home");
    symlink(&outside, &folder.join("tmp"));
    delete_private(&data, &folder.join("tmp")).unwrap();
    assert!(outside.join("keep").exists());
    assert!(folder.join("tmp").symlink_metadata().is_err());
    // A path through a link is refused.
    symlink(&outside, &folder.join("tmp"));
    assert!(delete_private(&data, &folder.join("tmp/keep")).is_err());
    assert!(outside.join("keep").exists());
}

#[test]
fn delete_private_refuses_a_link_at_the_private_folder() {
    let (_temp, data) = dir();
    let (_outside, outside) = dir();
    let target = private(&outside, "codex-login");
    std::fs::write(target.join("keep"), "x").unwrap();
    symlink(&target, &data.join("codex-login"));
    assert!(delete_private(&data, &data.join("codex-login")).is_err());
    assert!(delete_private(&data, &data.join("codex-login/keep")).is_err());
    assert!(target.join("keep").exists());
    // A dangling link is refused too, not taken as nothing to delete.
    std::fs::remove_dir_all(&target).unwrap();
    assert!(delete_private(&data, &data.join("codex-login")).is_err());
    assert!(data.join("codex-login").symlink_metadata().is_ok());
}

#[test]
fn link_makes_a_link_once_and_reads_it_back() {
    let (_temp, base) = dir();
    std::fs::create_dir(base.join("skills")).unwrap();
    let path = base.join("home/skills");
    link(&base.join("skills"), &path).unwrap();
    let target = PathBuf::from(read_link(&path).unwrap().unwrap());
    assert_eq!(target.canonicalize().unwrap(), base.join("skills"));
    assert!(link(&base.join("skills"), &path).is_err());
    std::fs::write(base.join("file"), "x").unwrap();
    assert_eq!(read_link(&base.join("file")).unwrap(), None);
    assert_eq!(read_link(&base.join("missing")).unwrap(), None);
}

#[test]
fn writes_refuse_parent_folder_parts() {
    assert!(writable("/a/../b").is_err());
}

#[test]
fn entries_names_a_folder_and_refuses_a_linked_one() {
    let (_temp, base) = dir();
    std::fs::write(base.join("b"), "x").unwrap();
    std::fs::create_dir(base.join("a")).unwrap();
    assert_eq!(entries(&base).unwrap(), ["a", "b"]);
    symlink(&base.join("a"), &base.join("linked"));
    assert!(entries(&base.join("linked")).is_err());
}
